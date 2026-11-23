// Calls the Fabric IQ MCP server directly (JSON-RPC over HTTP) with the az login token, to inspect tool output shapes.
// Usage: node scripts/mcp-probe.mjs <server: fabriciq|core> <tool> '<json args>' [outfile]
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const [server, tool, rawArgs = '{}', outFile] = process.argv.slice(2);
const url = `https://api.fabric.microsoft.com/v1/mcp/${server}`;
const token = execFileSync('az', ['account', 'get-access-token', '--resource', 'https://api.fabric.microsoft.com', '--query', 'accessToken', '-o', 'tsv'], {
  encoding: 'utf8',
  shell: process.platform === 'win32',
}).trim();

let session;
async function rpc(method, params, id) {
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  if (session) headers['Mcp-Session-Id'] = session;
  const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) });
  session = res.headers.get('mcp-session-id') ?? session;
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} -> ${res.status}: ${text.slice(0, 500)}`);
  const dataLine = text.split('\n').find((l) => l.startsWith('data:'));
  return JSON.parse(dataLine ? dataLine.slice(5).trim() : text);
}

await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'probe', version: '0.1' } }, 1);
await fetch(url, {
  method: 'POST',
  headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(session ? { 'Mcp-Session-Id': session } : {}) },
  body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
});

if (tool === '--list') {
  const listed = await rpc('tools/list', {}, 2);
  console.log(JSON.stringify(listed.result.tools.map((t) => ({ name: t.name, description: (t.description ?? '').slice(0, 160), required: t.inputSchema?.required })), null, 1));
} else {
  const result = await rpc('tools/call', { name: tool, arguments: JSON.parse(rawArgs) }, 3);
  const text = JSON.stringify(result.result ?? result);
  if (outFile) writeFileSync(outFile, text);
  console.log(`bytes: ${text.length}`);
  console.log(text.slice(0, 1500));
}
