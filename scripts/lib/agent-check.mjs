// Whether the published advisor agent answers: one short message sent through its endpoint, the way the app calls it. The Microsoft Copilot harness (preview) takes an agent on any model
// deployment and refuses some models only when it runs them ("400 Unsupported parameter: 'reasoning.effort' is not supported with this model": gpt-6.2-sol and gpt-6.2-astra on
// 23 November 2026), so a deployment and its smoke test send a message and say so, rather than leaving the first question in the app to find out.
import { azureToken, sleep } from './cli.mjs';

export const AGENT_AUDIENCE = 'https://ai.azure.com';
const ASK = 'Reply with the single word OK.';

const messageOf = (json, text) => String(json?.error?.message ?? json?.error ?? json?.message ?? text ?? '').replace(/\s+/g, ' ').slice(0, 300);

// { ok: true, seconds }, or { ok: false, kind, detail } where kind is
//   "model"       the harness answered that it cannot run the model (nothing will change by asking again),
//   "refused"     the project answered 401, 403 or 404, which is how a role assignment or a publication of a moment ago looks for several minutes (it is asked again, `attempts` times),
//   "unreachable" the network, a timeout, 429 or a 5xx answer persisted.
export async function agentAnswers({ projectEndpoint, agentName, token = () => azureToken(AGENT_AUDIENCE), request = fetch, attempts = 6, wait = sleep, waitMs = 20_000, timeoutMs = 120_000 }) {
  const base = `${String(projectEndpoint).replace(/\/$/, '')}/agents/${agentName}/endpoint/protocols/openai`;
  const post = async (route, body) => {
    const response = await request(`${base}/${route}?api-version=v1`, {
      method: 'POST', headers: { Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    let json;
    try { json = JSON.parse(text); } catch { json = {}; }
    return { status: response.status, json, text };
  };
  let last = { kind: 'unreachable', detail: 'no answer' };
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const started = Date.now();
    try {
      const conversation = await post('conversations', {});
      let answer = conversation;
      if (conversation.status >= 200 && conversation.status < 300) answer = await post('responses', { conversation: conversation.json.id, input: ASK, store: true });
      if (answer.status >= 200 && answer.status < 300) {
        if (answer.json.status === 'completed') return { ok: true, seconds: (Date.now() - started) / 1000 };
        return { ok: false, kind: 'model', detail: messageOf(answer.json, answer.text) || `the response ended as "${answer.json.status}"` };
      }
      if ([401, 403, 404].includes(answer.status)) last = { kind: 'refused', detail: `HTTP ${answer.status}` };
      else if (answer.status === 429 || answer.status >= 500) last = { kind: 'unreachable', detail: `HTTP ${answer.status}` };
      else return { ok: false, kind: 'model', detail: messageOf(answer.json, answer.text) || `HTTP ${answer.status}` };
    } catch (error) {
      last = { kind: 'unreachable', detail: error?.cause?.code ?? error?.name ?? error?.message ?? 'no answer' };
    }
    if (attempt < attempts) await wait(waitMs);
  }
  return { ok: false, ...last };
}
