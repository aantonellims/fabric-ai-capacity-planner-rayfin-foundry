// The route to a Fabric data agent, in one place so that a change of route is a change of this file. It does five things and keeps nothing of what a data agent answers:
//  1. finds the workspace and the agent (the Fabric REST API, read-only);
//  2. reads the agent's definition, to know which semantic models it uses before a question is asked (the definition API: Fabric gives it to people who can edit the agent). Fabric may prepare it in the
//     background (HTTP 202): the operation is then waited for at api.fabric.microsoft.com by its id, and the address that the answer names in its Location (a regional host that varies by tenant) is never fetched;
//  3. finds the workload host of the capacity, the way the Fabric data agent SDK does outside a notebook (the cluster of the tenant, then the workload host);
//  4. asks one question on the Responses route of that host, which answers as a stream of events, with the Power BI token and the stage in a header;
//  5. reads the stream only to COUNT the DAX queries of the agent (the tool calls named askPBI.tool.execute) and to collect the ids of the models they name. The answer, the generated DAX,
//     the natural-language query, the name of the model and the instructions pass through this module's parser and are dropped: the result of a question holds numbers, GUIDs and a status.
//
// The Responses route is not a documented API. It is what the SDK uses; the Assistants-style route that came before it (threads and runs) was withdrawn (HTTP 410), and this one may change
// the same way. A route that refuses is said so with what was tried (routeProblem), and this file is the place to fix.
//
// `fetch`, `token`, `sleep` are replaced in the tests. A question is never sent twice by itself: it costs the capacity of the agent.
import { randomUUID } from 'node:crypto';
import { GUID, sleep as wait } from './cli.mjs';

export const API_VERSION = '2024-05-01-preview';
export const FABRIC_RESOURCE = 'https://api.fabric.microsoft.com';
export const POWERBI_RESOURCE = 'https://analysis.windows.net/powerbi/api';
const FABRIC = 'https://api.fabric.microsoft.com';
const EXECUTE = 'askPBI.tool.execute';
// The stage of the agent that is asked: its draft (called the sandbox by the route) or what was published.
const STAGE_HEADER = { draft: 'sandbox', published: 'production' };
const ASK_TIMEOUT_MS = 300_000;
const POLL_MS = 3000;
const POLL_LIMIT_MS = 280_000;
const MAX_BODY_CHARS = 32 * 1024 * 1024;
// An operation that Fabric prepares in the background (the definition): it is looked at after the pause that Fabric asks for (Retry-After, which was 20 s when seen, never more than that), at most 60 times
// and for at most ten minutes in all.
const RETRY_AFTER_MAX_S = 20;
const OPERATION_PAUSE_MS = 2000;
const OPERATION_POLLS = 60;
const OPERATION_WAIT_MS = 600_000;
const STILL_WORKING = ['notstarted', 'running'];
// The addresses that a token is sent to when the service names them: Microsoft's, as hosts and nothing else (no port, no user, no path).
const HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;
const MICROSOFT = /\.(windows\.net|microsoft\.com|powerbi\.com)$/i;
const TOKEN_LIKE = /^[A-Za-z0-9_.-]{1,80}$/;

export class RouteError extends Error {
  constructor(message, { code = 'ROUTE', status } = {}) {
    super(message);
    this.name = 'RouteError';
    this.code = code;
    this.status = status;
  }
}

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const lower = (value) => String(value ?? '').trim().toLowerCase();
const microsoftHost = (host) => typeof host === 'string' && HOST.test(host) && MICROSOFT.test(host);
const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;

// How long Fabric asks to wait before the next look at an operation (Retry-After, in seconds), as milliseconds; `fallback` when it says nothing that can be used.
function retryAfterMs(headers, fallback) {
  const seconds = Number(headers.get('retry-after'));
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, RETRY_AFTER_MAX_S) * 1000 : fallback;
}

// The operation that Fabric started, by its id: the header x-ms-operation-id, or else the last part of the Location when its path is exactly /v1/operations/<id>. Only the id is taken from the Location,
// never its address: Fabric names a regional host there that varies by tenant and region, and the token goes to api.fabric.microsoft.com only, where the operation is read by its id.
function operationIdOf(headers) {
  const header = (headers.get('x-ms-operation-id') ?? '').trim();
  if (GUID.test(header)) return header.toLowerCase();
  let path = '';
  try { path = new URL(headers.get('location') ?? '', `${FABRIC}/`).pathname; } catch { return null; }
  const id = /^\/v1\/operations\/([^/]+)$/.exec(path)?.[1];
  return id && GUID.test(id) ? id.toLowerCase() : null;
}

const TRIED = [
  'What was tried (the route that the Fabric data agent SDK uses when it runs outside a notebook; it is not a documented API and may have changed):',
  '  1. GET https://api.fabric.microsoft.com/powerbi/globalservice/v201606/clusterDetails, with a Power BI token: the cluster of your tenant.',
  '  2. POST <cluster>/metadata/v201606/generatemwctokenv2 for the workload ML, the workspace and its capacity: the workload host.',
  `  3. POST https://<workload host>/webapi/capacities/<capacity>/workloads/ML/AISkill/Automatic/v1/workspaces/<workspace>/artifacts/<agent>/responses?api-version=${API_VERSION}, with the stage in the header x-ms-ai-aiskill-stage.`,
].join('\n');

// Why the route refused, in words that say what to do. Nothing that the service wrote is repeated.
function routeProblem(status) {
  switch (status) {
    case 401:
      return `The data agent route did not accept your sign-in (HTTP 401). Sign in again with "az login" (to the tenant of the agent's workspace) and run the command again. If you have just done that, the route may have changed.\n${TRIED}`;
    case 403:
      return 'You are not allowed to ask this agent (HTTP 403): you need at least Read on it (and on the semantic models it uses), and the capacity of the agent must be running.';
    case 404:
      return `The data agent route answered HTTP 404 (not found). The agent itself was found through the Fabric API, so the route may have changed since this tool was written.\n${TRIED}\nThis file is the one to fix: scripts/lib/measure-route.mjs.`;
    default:
      return `The data agent route answered HTTP ${status} (Gone): it has been withdrawn, as the Assistants-style route before it was.\n${TRIED}\nThis file is the one to fix: scripts/lib/measure-route.mjs.`;
  }
}

function fabricProblem(status, json, what) {
  if (status === 401) return 'Fabric did not accept your sign-in (HTTP 401). Sign in again with "az login" and run the command again.';
  if (status === 403) return `You cannot read the ${what} (HTTP 403): you need at least Read on it.`;
  if (status === 404) return `The ${what} was not found, or you cannot see it (HTTP 404).`;
  const code = typeof json?.errorCode === 'string' && TOKEN_LIKE.test(json.errorCode) ? ` (${json.errorCode})` : '';
  return `Fabric answered HTTP ${status}${code} for the ${what}.`;
}

// The events of an answer that is a stream: blocks that end with a blank line, each with an "event:" and some "data:" lines; lines that start with ":" are comments (keep-alives).
function* streamEvents(text) {
  for (const block of text.replace(/\r\n/g, '\n').split('\n\n')) {
    let type = '';
    const data = [];
    for (const line of block.split('\n')) {
      if (line.startsWith(':')) continue;
      if (line.startsWith('event:')) type = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    }
    const payload = data.join('\n');
    if (payload === '' || payload === '[DONE]') continue;
    let json;
    try { json = JSON.parse(payload); } catch { continue; }
    if (isObject(json)) yield { type: type || (typeof json.type === 'string' ? json.type : ''), json };
  }
}

const TERMINAL = /^response\.(completed|failed|incomplete|cancelled)$/;
const errorCodeOf = (error) => (isObject(error) && typeof error.code === 'string' && TOKEN_LIKE.test(error.code) ? error.code : null);
// The model that a tool call names, if its arguments say so: the one id taken from the call, and none of the rest.
function modelOf(args) {
  try {
    const id = (typeof args === 'string' ? JSON.parse(args) : args)?.datasource_artifact_id;
    return typeof id === 'string' && GUID.test(id) ? id.toLowerCase() : null;
  } catch {
    return null;
  }
}

// What an answer says that this tool needs: its status, its id (to ask again when it is not done), the code of its failure, and for each DAX tool call the models it names.
function readAnswer(text) {
  const calls = new Map();
  const note = (item) => {
    if (!isObject(item) || item.type !== 'function_call' || item.name !== EXECUTE) return;
    const key = String(item.call_id ?? item.id ?? `call-${calls.size}`);
    const models = calls.get(key) ?? new Set();
    const model = modelOf(item.arguments);
    if (model) models.add(model);
    calls.set(key, models);
  };
  let status = null;
  let id = null;
  let errorCode = null;
  const first = text.trimStart();
  if (first.startsWith('{')) {
    let document = null;
    try { document = JSON.parse(first); } catch { document = null; }
    if (isObject(document)) {
      const response = isObject(document.response) ? document.response : document;
      status = typeof response.status === 'string' ? response.status : null;
      id = typeof response.id === 'string' ? response.id : null;
      errorCode = errorCodeOf(response.error);
      if (Array.isArray(response.output)) response.output.forEach(note);
    }
  } else {
    for (const { type, json } of streamEvents(text)) {
      if (/^response\.output_item\.(added|done)$/.test(type)) note(json.item);
      else if (TERMINAL.test(type)) {
        const response = isObject(json.response) ? json.response : {};
        status = typeof response.status === 'string' ? response.status : type.slice('response.'.length);
        id = typeof response.id === 'string' ? response.id : id;
        errorCode = errorCodeOf(response.error) ?? errorCode;
        if (Array.isArray(response.output)) response.output.forEach(note);
      } else if (type === 'response.created' && isObject(json.response) && typeof json.response.id === 'string') id = json.response.id;
      else if (type === 'error') errorCode = errorCodeOf(json) ?? errorCodeOf(json.error) ?? errorCode;
    }
  }
  return { status, id, errorCode, calls };
}

// The text of a body, up to a limit, from the stream when it has one.
async function textOf(response) {
  const reader = response.body?.getReader?.();
  if (!reader) return String(await response.text()).slice(0, MAX_BODY_CHARS + 1);
  const decoder = new TextDecoder();
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
    if (text.length > MAX_BODY_CHARS) { await reader.cancel().catch(() => {}); break; }
  }
  return text + decoder.decode();
}

// An abort signal that fires after `ms`, or when `signal` does.
function limited(signal, ms) {
  const controller = new AbortController();
  AbortSignal.timeout(ms).addEventListener('abort', () => controller.abort(new Error('timeout')), { once: true });
  signal?.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
  if (signal?.aborted) controller.abort(signal.reason);
  return controller.signal;
}

const failure = (httpStatus, reason, extra = {}) => ({ ok: false, httpStatus, status: extra.status ?? null, toolCalls: extra.toolCalls ?? 0, models: extra.models ?? [], reason });
const dropped = (error) => error?.cause?.code ?? error?.cause?.message ?? error?.message ?? 'unknown';
// A body that is not going to be read is let go of, without waiting for it (what it says is of no use and is never read).
const release = (response) => { response.body?.cancel?.().catch(() => {}); };

export function createRoute({ fetch: request = fetch, token, sleep = wait, now = Date.now }) {
  // ---------- the Fabric REST API (reads) ----------
  // Only paths of the Fabric REST API, which all go to api.fabric.microsoft.com with the Fabric token: no address that a service names is ever passed here.
  async function fabric(method, path, body) {
    if (!path.startsWith('/')) throw new Error('internal error: a path of the Fabric REST API starts with "/"');
    const url = `${FABRIC}/v1${path}`;
    for (let attempt = 1; ; attempt++) {
      let response;
      try {
        response = await request(url, {
          method,
          headers: { Authorization: `Bearer ${await token(FABRIC_RESOURCE)}`, Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(60_000),
        });
      } catch (error) {
        if (method === 'GET' && attempt < 3) { await sleep(2000 * attempt); continue; }
        throw new RouteError(`Fabric gave no answer (${dropped(error)}).`);
      }
      if (method === 'GET' && [429, 503, 504].includes(response.status) && attempt < 3) {
        await sleep(Math.min(30, Number(response.headers.get('retry-after')) || 2 * attempt) * 1000);
        continue;
      }
      const text = await response.text();
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch { json = null; }
      return { status: response.status, json, headers: response.headers };
    }
  }

  async function listAll(path, what) {
    const all = [];
    let next = path;
    for (let page = 0; page < 100 && next; page++) {
      const { status, json } = await fabric('GET', next);
      if (status !== 200 || !Array.isArray(json?.value)) throw new RouteError(fabricProblem(status, json, what), { status });
      all.push(...json.value);
      next = typeof json.continuationToken === 'string' && json.continuationToken ? `${path}${path.includes('?') ? '&' : '?'}continuationToken=${encodeURIComponent(json.continuationToken)}` : null;
    }
    return all;
  }

  const workspaceOf = (item) => ({ id: lower(item.id), name: String(item.displayName ?? ''), capacityId: item.capacityId ? lower(item.capacityId) : null });

  async function workspaceCapacity(workspaceId) {
    const { status, json } = await fabric('GET', `/workspaces/${lower(workspaceId)}`);
    if (status !== 200 || !json?.id) throw new RouteError(fabricProblem(status, json, `workspace ${workspaceId}`), { status });
    return workspaceOf(json).capacityId;
  }

  async function resolveWorkspace(nameOrId) {
    const text = String(nameOrId).trim();
    if (GUID.test(text)) {
      const { status, json } = await fabric('GET', `/workspaces/${text.toLowerCase()}`);
      if (status !== 200 || !json?.id) throw new RouteError(fabricProblem(status, json, `workspace "${text}"`), { status });
      return workspaceOf(json);
    }
    const all = await listAll('/workspaces', 'list of workspaces');
    const found = all.filter((item) => lower(item.displayName) === text.toLowerCase());
    if (found.length === 0) throw new RouteError(`No workspace called "${text}" is visible to you (${plural(all.length, 'workspace', 'workspaces')} listed). Give its id instead, or check the name.`);
    if (found.length > 1) throw new RouteError(`${found.length} workspaces are called "${text}": use the id of the one you mean.`);
    const workspace = workspaceOf(found[0]);
    return workspace.capacityId ? workspace : { ...workspace, capacityId: await workspaceCapacity(workspace.id) };
  }

  async function resolveAgent(workspaceId, nameOrId) {
    const text = String(nameOrId).trim();
    const items = `/workspaces/${lower(workspaceId)}/items`;
    if (GUID.test(text)) {
      const { status, json } = await fabric('GET', `${items}/${text.toLowerCase()}`);
      if (status !== 200 || !json?.id) throw new RouteError(fabricProblem(status, json, `data agent "${text}"`), { status });
      if (json.type !== 'DataAgent') throw new RouteError(`The item "${text}" is a ${String(json.type ?? 'different kind of item')}, not a data agent.`);
      return { id: lower(json.id), name: String(json.displayName ?? '') };
    }
    const all = await listAll(`${items}?type=DataAgent`, 'list of data agents');
    const found = all.filter((item) => lower(item.displayName) === text.toLowerCase());
    if (found.length === 0) throw new RouteError(`No data agent called "${text}" is visible to you in that workspace (${plural(all.length, 'data agent', 'data agents')} listed). Give its id instead, or check the name.`);
    if (found.length > 1) throw new RouteError(`${found.length} data agents are called "${text}" in that workspace: use the id of the one you mean.`);
    return { id: lower(found[0].id), name: String(found[0].displayName ?? '') };
  }

  // ---------- the models of the agent ----------
  // From the definition of the agent: its data sources, the semantic models among them. Unreadable is a result, not an error: Fabric gives the definition to people who can edit the agent.
  async function dataSources({ workspaceId, agentId, stage }) {
    const start = `/workspaces/${lower(workspaceId)}/dataAgents/${lower(agentId)}/getDefinition`;
    let answer = await fabric('POST', start);
    const unreadable = (status, json) => ({ ok: false, reason: `Fabric answered HTTP ${status}${typeof json?.errorCode === 'string' && TOKEN_LIKE.test(json.errorCode) ? ` (${json.errorCode})` : ''} when asked for the definition of the agent.` });
    if (answer.status === 202) {
      // Fabric prepares the definition in the background. It is waited for by the id of its operation at Fabric's own address; the Location is not followed (see operationIdOf).
      const id = operationIdOf(answer.headers);
      if (!id) return { ok: false, reason: 'Fabric said it was preparing the definition of the agent but did not say which operation to wait for, so it was not followed.' };
      let pause = retryAfterMs(answer.headers, OPERATION_PAUSE_MS);
      let waited = 0;
      let state = null;
      for (let poll = 0; poll < OPERATION_POLLS && waited + pause <= OPERATION_WAIT_MS; poll++) {
        await sleep(pause);
        waited += pause;
        state = await fabric('GET', `/operations/${id}`);
        if (state.status !== 200 || !STILL_WORKING.includes(lower(state.json?.status))) break;
        pause = retryAfterMs(state.headers, pause);
      }
      if (state !== null && state.status !== 200) return unreadable(state.status, state.json);
      const finished = lower(state?.json?.status);
      if (finished !== 'succeeded') {
        if (finished === 'failed') return { ok: false, reason: 'Fabric could not prepare the definition of the agent.' };
        return { ok: false, reason: state === null || STILL_WORKING.includes(finished) ? 'Fabric was still preparing the definition of the agent when the tool stopped waiting for it.' : 'Fabric did not finish preparing the definition of the agent.' };
      }
      answer = await fabric('GET', `/operations/${id}/result`);
    }
    if (answer.status !== 200) return unreadable(answer.status, answer.json);
    const parts = answer.json?.definition?.parts;
    if (!Array.isArray(parts)) return { ok: false, reason: 'The definition of the agent has no parts that this tool can read.' };
    // A definition whose parts are not the ones this tool knows would otherwise read as an agent with no model, and an allow-list would pass it: unknown is not empty.
    const paths = parts.map((part) => (isObject(part) && typeof part.path === 'string' ? part.path : ''));
    if (!paths.some((path) => path.startsWith('Files/Config/'))) return { ok: false, reason: 'The definition of the agent is not in the form this tool reads (parts under Files/Config/).' };
    if (!paths.some((path) => path.startsWith(`Files/Config/${stage}/`))) return { ok: false, kind: 'no-stage', reason: `The definition of the agent has no ${stage} stage.` };

    const semanticModels = [];
    let otherSources = 0;
    const unreadableSource = { ok: false, reason: 'A data source of the agent could not be read from its definition.' };
    for (const part of parts) {
      if (!isObject(part) || typeof part.path !== 'string') continue;
      const match = /^Files\/Config\/(draft|published)\/[^/]+\/datasource\.json$/.exec(part.path);
      if (!match || match[1] !== stage) continue;
      // A data source that cannot be read is not a data source that is not there: with an allow-list, the models behind it would pass unseen.
      if (part.payloadType !== 'InlineBase64') return unreadableSource;
      let source = null;
      try { source = JSON.parse(Buffer.from(String(part.payload), 'base64').toString('utf8')); } catch { return unreadableSource; }
      if (!isObject(source)) return unreadableSource;
      if (/^semantic[_ -]?model$/i.test(String(source.type))) {
        if (!GUID.test(String(source.artifactId)) || !GUID.test(String(source.workspaceId))) return unreadableSource;
        semanticModels.push({ id: lower(source.artifactId), workspaceId: lower(source.workspaceId) });
      } else otherSources += 1;
    }
    return { ok: true, semanticModels, otherSources };
  }

  // ---------- the route to the agent ----------
  async function workloadBase({ workspaceId, agentId, capacityId }) {
    const headers = async () => ({ Authorization: `Bearer ${await token(POWERBI_RESOURCE)}`, Accept: 'application/json', 'Content-Type': 'application/json' });
    const step = async (what, url, init) => {
      let response;
      try { response = await request(url, { ...init, headers: await headers(), signal: AbortSignal.timeout(60_000) }); } catch (error) {
        throw new RouteError(`The data agent route gave no answer to ${what} (${dropped(error)}).\n${TRIED}`);
      }
      const text = await response.text();
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch { json = null; }
      if (!response.ok) throw new RouteError(`The data agent route answered HTTP ${response.status} to ${what}.${response.status === 401 ? ' Sign in again with "az login" and run the command again.' : ''}\n${TRIED}`, { status: response.status, code: 'DISCOVERY' });
      return json;
    };
    const cluster = await step('the request for your cluster', `${FABRIC}/powerbi/globalservice/v201606/clusterDetails`, { method: 'GET' });
    const clusterUrl = String(cluster?.clusterUrl ?? '').replace(/\/$/, '');
    let clusterHost = '';
    try { const url = new URL(clusterUrl); clusterHost = url.protocol === 'https:' && !url.port && !url.username && url.pathname === '/' ? url.hostname : ''; } catch { clusterHost = ''; }
    if (!microsoftHost(clusterHost)) throw new RouteError(`The cluster address that the service gave (${clusterUrl.slice(0, 120) || 'none'}) is not a Microsoft one, so no token was sent to it.\n${TRIED}`);
    const issued = await step('the request for the workload host', `${clusterUrl}/metadata/v201606/generatemwctokenv2`, {
      method: 'POST', body: JSON.stringify({ capacityObjectId: lower(capacityId), workspaceObjectId: lower(workspaceId), workloadType: 'ML' }),
    });
    const host = issued?.TargetUriHost;
    if (host === undefined || host === null || host === '') throw new RouteError(`The service did not name a workload host for this workspace and capacity.\n${TRIED}`);
    if (!microsoftHost(host)) throw new RouteError(`The workload host that the service gave (${String(host).slice(0, 120)}) is not a Microsoft one, so no token was sent to it.\n${TRIED}`);
    return `https://${host}/webapi/capacities/${lower(capacityId)}/workloads/ML/AISkill/Automatic/v1/workspaces/${lower(workspaceId)}/artifacts/${lower(agentId)}`;
  }

  const answerHeaders = async (stage) => ({
    Authorization: `Bearer ${await token(POWERBI_RESOURCE)}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
    ActivityId: randomUUID(),
    'x-ms-workload-resource-moniker': randomUUID(),
    'x-ms-ai-assistant-scenario': 'aiskill',
    'x-ms-ai-aiskill-stage': STAGE_HEADER[stage] ?? STAGE_HEADER.draft,
    'X-Taxonomy-TrafficType': 'Production',
    'x-llm-service-tier': 'default',
  });

  // One question. Resolves with a summary: { ok, httpStatus, status, toolCalls, models, reason? }. It throws a RouteError when the route itself refuses (401, 403, 404, 410), because then no
  // question can be asked; any other trouble fails this question only.
  async function ask({ base, question, stage, signal }) {
    const abort = limited(signal, ASK_TIMEOUT_MS);
    // The headers come first: when the sign-in fails here, nothing has been sent.
    const headers = await answerHeaders(stage);
    let response;
    try {
      // The model name is the one the SDK sends; the agent answers with its own.
      response = await request(`${base}/responses?api-version=${API_VERSION}`, { method: 'POST', headers, body: JSON.stringify({ model: 'gpt-5.1', input: question }), signal: abort });
    } catch (error) {
      return failure(null, `The route gave no answer (${dropped(error)}).`);
    }
    if ([401, 403, 404, 410].includes(response.status)) {
      release(response);
      throw new RouteError(routeProblem(response.status), { code: 'ROUTE_REFUSED', status: response.status });
    }
    if (!response.ok) {
      release(response);
      return failure(response.status, `The route answered HTTP ${response.status}.`);
    }

    let text;
    try { text = await textOf(response); } catch (error) { return failure(response.status, `The answer could not be read (${dropped(error)}).`); }
    if (text.length > MAX_BODY_CHARS) return failure(response.status, 'The answer was larger than 32 MiB and was not read.');
    let answer = readAnswer(text);
    text = '';

    // An answer in one document that is not done yet is asked about until it is, up to the time a question is given.
    const give = now() + POLL_LIMIT_MS;
    while (['queued', 'in_progress'].includes(answer.status) && answer.id && /^[A-Za-z0-9_-]{1,128}$/.test(answer.id) && now() < give) {
      await sleep(POLL_MS);
      let poll;
      try {
        poll = await request(`${base}/responses/${answer.id}?api-version=${API_VERSION}`, { method: 'GET', headers: await answerHeaders(stage), signal: abort });
      } catch (error) {
        return failure(response.status, `The route gave no answer when asked whether the answer was done (${dropped(error)}).`);
      }
      if (!poll.ok) return failure(poll.status, `The route answered HTTP ${poll.status} when asked whether the answer was done.`);
      answer = readAnswer(await textOf(poll));
    }

    const models = [...new Set([...answer.calls.values()].flatMap((set) => [...set]))];
    const summary = { httpStatus: response.status, status: answer.status, toolCalls: answer.calls.size, models };
    if (answer.status === 'completed') return { ok: true, ...summary };
    const reason = answer.status === null
      ? 'The answer ended before the answer was complete.'
      : answer.status === 'failed' ? `The agent answered with a failure${answer.errorCode ? ` (${answer.errorCode})` : ''}.` : `The answer did not complete (${TOKEN_LIKE.test(answer.status) ? answer.status : 'unknown status'}).`;
    return { ok: false, ...summary, reason };
  }

  return { resolveWorkspace, workspaceCapacity, resolveAgent, dataSources, workloadBase, ask };
}
