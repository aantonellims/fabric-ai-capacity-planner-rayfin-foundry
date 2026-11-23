// Experiment: does a hung round recover if we abort the stream after the function_call and send its output?
import { execFileSync } from 'node:child_process';
import { agentBase } from './agent-base.mjs';

const BASE = agentBase();
const token = execFileSync('az', ['account', 'get-access-token', '--resource', 'https://ai.azure.com', '--query', 'accessToken', '-o', 'tsv'], {
  encoding: 'utf8',
  shell: process.platform === 'win32',
}).trim();
const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
const t0 = Date.now();
const stamp = () => `${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s`;

const conversation = (await (await fetch(`${BASE}/conversations?api-version=v1`, { method: 'POST', headers, body: '{}' })).json()).id;
console.log(stamp(), 'conversation', conversation);

const controller = new AbortController();
const res = await fetch(`${BASE}/responses?api-version=v1`, {
  method: 'POST',
  headers,
  signal: controller.signal,
  body: JSON.stringify({
    conversation,
    store: true,
    stream: true,
    input: "In the SAME step, call get_scenario and also search for a semantic model named 'FUAM_Core_SM' with your Fabric search tool. Do not load any skill.",
  }),
});
const decoder = new TextDecoder();
let buffer = '';
let functionCall = null;
let responseId = null;
try {
  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let idx;
    while ((idx = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      const event = /^event: (.*)$/m.exec(block)?.[1];
      const data = /^data: (.*)$/m.exec(block)?.[1];
      let json = null;
      try {
        json = data ? JSON.parse(data) : null;
      } catch {
        /* ignore */
      }
      if (event === 'response.created') responseId = json?.response?.id ?? responseId;
      if (event === 'response.output_item.done' && json?.item?.type === 'function_call' && json.item.name === 'get_scenario') {
        functionCall = json.item;
        console.log(stamp(), 'function_call done', functionCall.call_id, 'response', responseId);
        setTimeout(() => controller.abort(), 8000);
      }
      if (event === 'response.completed') console.log(stamp(), 'completed normally');
    }
  }
} catch (error) {
  console.log(stamp(), 'stream aborted:', error.name);
}

if (!functionCall) {
  console.log('no function call seen');
  process.exit(0);
}

console.log(stamp(), 'sending function output');
const res2 = await fetch(`${BASE}/responses?api-version=v1`, {
  method: 'POST',
  headers,
  signal: AbortSignal.timeout(120_000),
  body: JSON.stringify({
    conversation,
    store: true,
    input: [{ type: 'function_call_output', call_id: functionCall.call_id, output: JSON.stringify({ capacity: { currentSku: 'F8' } }) }],
  }),
});
const text = await res2.text();
console.log(stamp(), 'HTTP', res2.status);
try {
  const j = JSON.parse(text);
  console.log('status', j.status, 'items', (j.output ?? []).map((o) => `${o.type}${o.name ? ':' + o.name : ''}`).join(', '));
  console.log('text', (j.output ?? []).filter((o) => o.type === 'message').map((o) => (o.content ?? []).map((c) => c.text).join('')).join(' ').slice(0, 400));
  if (j.error) console.log('error', JSON.stringify(j.error).slice(0, 300));
} catch {
  console.log(text.slice(0, 600));
}
