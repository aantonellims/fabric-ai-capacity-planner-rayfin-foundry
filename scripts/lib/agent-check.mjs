// Whether the published advisor agent answers: one short message sent through its endpoint, the way the app calls it. The Microsoft Copilot harness (preview) takes an agent on any model
// deployment and refuses some models only when it runs them ("400 Unsupported parameter: 'reasoning.effort' is not supported with this model": gpt-6.2-sol and gpt-6.2-astra on
// 23 November 2026), so a deployment and its smoke test send a message and say so, rather than leaving the first question in the app to find out.
import { azureToken, sleep } from './cli.mjs';
import { INCONSISTENT_WAIT_MS, isNotConsistent, newBudget } from './foundry-wait.mjs';

export const AGENT_AUDIENCE = 'https://ai.azure.com';
const ASK = 'Reply with the single word OK.';

const messageOf = (json, text) => String(json?.error?.message ?? json?.error ?? json?.message ?? text ?? '').replace(/\s+/g, ' ').slice(0, 300);

// { ok: true, seconds }, or { ok: false, kind, detail } where kind is
//   "model"       the harness answered that it cannot run the model (nothing will change by asking again),
//   "stale"       the project answered what a project of the same name that was deleted and created again answers for a while (404 "Project not found" or "Subdomain does not map to a
//                 resource", 409 "The project workspace identity changed ..."; see foundry-wait.mjs): it is asked again for as long as `budget` lasts (about six minutes, shared with the
//                 other calls of a run: the endpoint flaps, so a call that worked says nothing about the next one), and then reported,
//   "refused"     the project answered 401, 403 or another 404, which is how a role assignment or a publication of a moment ago looks for several minutes (it is asked again, `attempts` times),
//   "unreachable" the network, a timeout, 429 or a 5xx answer persisted.
// Every other 409 is an answer and is reported at once, as before.
export async function agentAnswers({
  projectEndpoint, agentName, token = () => azureToken(AGENT_AUDIENCE), request = fetch, attempts = 6, budget = newBudget(), wait = sleep, waitMs = 20_000, timeoutMs = 120_000, now = Date.now,
}) {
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
  let tries = 0;
  for (; ;) {
    const started = now();
    let stale = false;
    try {
      const conversation = await post('conversations', {});
      let answer = conversation;
      if (conversation.status >= 200 && conversation.status < 300) answer = await post('responses', { conversation: conversation.json.id, input: ASK, store: true });
      if (answer.status >= 200 && answer.status < 300) {
        if (answer.json.status === 'completed') return { ok: true, seconds: (now() - started) / 1000 };
        return { ok: false, kind: 'model', detail: messageOf(answer.json, answer.text) || `the response ended as "${answer.json.status}"` };
      }
      stale = isNotConsistent(`${answer.status} ${answer.text}`);
      if (stale) last = { kind: 'stale', detail: `HTTP ${answer.status} (${messageOf(answer.json, answer.text)})` };
      else if ([401, 403, 404].includes(answer.status)) last = { kind: 'refused', detail: `HTTP ${answer.status}` };
      else if (answer.status === 429 || answer.status >= 500) last = { kind: 'unreachable', detail: `HTTP ${answer.status}` };
      else return { ok: false, kind: 'model', detail: messageOf(answer.json, answer.text) || `HTTP ${answer.status}` };
    } catch (error) {
      last = { kind: 'unreachable', detail: error?.cause?.code ?? error?.name ?? error?.message ?? 'no answer' };
    }
    if (stale) {
      budget.leftMs -= Math.floor((now() - started) / 1000) * 1000;
      if (budget.leftMs < INCONSISTENT_WAIT_MS) return { ok: false, ...last };
      budget.leftMs -= INCONSISTENT_WAIT_MS;
      await wait(INCONSISTENT_WAIT_MS);
    } else {
      if (++tries >= attempts) return { ok: false, ...last };
      await wait(waitMs);
    }
  }
}
