// What the Microsoft Foundry service answers when a project is not consistent: it was deleted and created again with the same name, and the service still holds what the earlier one left
// (D-030, measured on 8 December 2026). The new account and project were there for Azure Resource Manager (provisioningState Succeeded) and the name resolved, but the data plane showed the
// OLD project: its three Skills and its agent had been created hours before the new account existed, and for more than twenty-five minutes it answered on and off, 200 and then
//   404 {"error":{"code":"NotFound","message":"Project not found"}}
//   404 {"error":{"code":"ResourceNotFound","message":"Subdomain does not map to a resource."}}
//   409 {"error":{"code":"conflict","message":"The project workspace identity changed during version creation. Read the current agent and retry."}}
// With a new environment name, the same code in the same minute had none of them. So a success proves nothing about the next call: every call to the project waits for these three answers, for
// a bounded time in all (INCONSISTENT_TOTAL_MS, shared by the calls of one run), and then stops with staleProjectMessage. Every other 404 and 409 is an answer (a Skill, a version or an agent
// that is not there, a version that already exists) and is reported at once. Nothing is deleted to get past it.
import { sleep } from './cli.mjs';

// The answers, as a status and the words of the message: both have to be there, so that the same words in another answer (a 400, a Skill that has such a name) are not taken for these.
const NOT_CONSISTENT = [
  { status: 404, words: /\bProject not found\b/i },
  { status: 404, words: /\bSubdomain does not map to a resource\b/i },
  { status: 409, words: /\bproject workspace identity changed\b/i },
];
export const isNotConsistent = (text) => {
  const said = String(text ?? '');
  return NOT_CONSISTENT.some(({ status, words }) => new RegExp(`\\b${status}\\b`).test(said) && words.test(said));
};

// About six minutes of waiting in all, shared by every call of a run (a budget is { leftMs }): 18 waits of 20 seconds.
export const INCONSISTENT_TOTAL_MS = 6 * 60_000;
export const INCONSISTENT_WAIT_MS = 20_000;
export const newBudget = () => ({ leftMs: INCONSISTENT_TOTAL_MS });
export const WAITING_FOR_FOUNDRY = '  waiting for the Foundry service: it answers 404 or 409 for a while when a project of the same name was deleted and created again (this can take a few minutes)...';
export const NOT_CONSISTENT_CODE = 'FOUNDRY_NOT_CONSISTENT';

const plain = (value, length = 80) => String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, length);
// The end of what the service said, where its own words are (what comes first is the address that was called).
const tail = (value, length = 300) => {
  const text = plain(value, Number.MAX_SAFE_INTEGER);
  return text.length > length ? `...${text.slice(-(length - 3))}` : text;
};

// The one message a run ends with when the wait is over. `about` says which deployment it is ({ environment, account, project }, as far as it is known), `answer` is what the service said last.
export function staleProjectMessage({ environment, account, project } = {}, answer) {
  const env = plain(environment, 20);
  const details = [env && `environment "${env}"`, account && `account ${plain(account)}`, project && `project ${plain(project)}`].filter(Boolean).join(', ');
  const last = tail(answer);
  const message = `The Microsoft Foundry service still holds data of an earlier project with this name${details ? ` (${details})` : ''}: it answers 404/409 for a while after a project is deleted and created again. `
    + `Use another --environment name (for example ${env ? `${env.slice(0, 19)}2` : '<environment>2'}) for the new deployment, or try again later (it was still there after 8 hours in one measurement). Nothing was deleted.`;
  return last ? `${message}\nThe last answer of the service: ${last}` : message;
}

// A call to the project whose answer is read, made again for as long as the answer is one of those and the budget lasts, and given back as it came otherwise (after the wait too).
// `call` returns what fetch returns; the answer has status, ok, and text() and json() that can be read as often as needed. The budget counts the time of the calls as well as the waits.
export async function waitUntilConsistent(call, { wait = sleep, say = console.log, budget = newBudget(), waitMs = INCONSISTENT_WAIT_MS, now = Date.now } = {}) {
  for (; ;) {
    const started = now();
    const response = await call();
    const text = await response.text();
    const answer = { status: response.status, ok: response.status >= 200 && response.status < 300, text: async () => text, json: async () => JSON.parse(text) };
    if (!isNotConsistent(`${response.status} ${text}`)) return answer;
    budget.leftMs -= Math.floor((now() - started) / 1000) * 1000;
    if (budget.leftMs < waitMs) return answer;
    budget.leftMs -= waitMs;
    say(WAITING_FOR_FOUNDRY);
    await wait(waitMs);
  }
}
