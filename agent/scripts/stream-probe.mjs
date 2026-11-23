// Streams one agent round and prints a timeline of output items, to see where the time goes.
// Usage: node scripts/stream-probe.mjs --q "message" [--conv conv_id] [--max-tool-calls n]
import { execFileSync } from 'node:child_process';
import { agentBase } from './agent-base.mjs';

const BASE = agentBase();
const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const token = execFileSync('az', ['account', 'get-access-token', '--resource', 'https://ai.azure.com', '--query', 'accessToken', '-o', 'tsv'], {
  encoding: 'utf8',
  shell: process.platform === 'win32',
}).trim();
const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

let conversation = arg('conv');
if (!conversation) {
  const res = await fetch(`${BASE}/conversations?api-version=v1`, { method: 'POST', headers, body: '{}' });
  conversation = (await res.json()).id;
}
const body = { conversation, input: arg('q'), store: true, stream: true };
if (arg('max-tool-calls')) body.max_tool_calls = Number(arg('max-tool-calls'));
if (arg('parallel') === 'false') body.parallel_tool_calls = false;

const t0 = Date.now();
const stamp = () => `${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s`;
const res = await fetch(`${BASE}/responses?api-version=v1`, {
  method: 'POST',
  headers,
  body: JSON.stringify(body),
  signal: AbortSignal.timeout(Number(arg('timeout', '120')) * 1000),
});
console.log(`${stamp()} HTTP ${res.status}`);
if (!res.ok) {
  console.log((await res.text()).slice(0, 800));
  process.exit(1);
}
const decoder = new TextDecoder();
let buffer = '';
for await (const chunk of res.body) {
  buffer += decoder.decode(chunk, { stream: true });
  let idx;
  while ((idx = buffer.indexOf('\n\n')) >= 0) {
    const block = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 2);
    const event = /^event: (.*)$/m.exec(block)?.[1];
    const data = /^data: (.*)$/m.exec(block)?.[1];
    if (!event) continue;
    let json = null;
    try {
      json = data ? JSON.parse(data) : null;
    } catch {
      /* ignore */
    }
    if (event === 'response.output_item.added') {
      const item = json?.item ?? {};
      console.log(`${stamp()} + ${item.type}${item.name ? ' ' + (item.server_label ? item.server_label + '.' : '') + item.name : ''}`);
    } else if (event === 'response.output_item.done') {
      const item = json?.item ?? {};
      const extra = item.type === 'mcp_call' ? ` args=${(item.arguments ?? '').slice(0, 120)} out=${String(item.output ?? item.error ?? '').length}B` : '';
      console.log(`${stamp()} - ${item.type}${item.name ? ' ' + item.name : ''}${extra}`);
    } else if (event === 'response.completed' || event === 'response.failed' || event === 'response.incomplete') {
      console.log(`${stamp()} ${event} usage=${JSON.stringify(json?.response?.usage ?? {})}${json?.response?.error ? ' error=' + JSON.stringify(json.response.error).slice(0, 300) : ''}`);
    } else if (event === 'error') {
      console.log(`${stamp()} ERROR ${String(data).slice(0, 400)}`);
    }
  }
}
console.log(`${stamp()} end of stream`);
