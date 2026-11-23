// Captures the Fabric IQ MCP output for the demo model as text fixtures: the same text the app's fabricIq function returns.
// Usage: node demo-model/capture-fixtures.mjs --workspace <id> [--id <semantic model id>] [--out <dir>]
// Writes demo-schema.txt (GetSemanticModelSchema) and demo-execute-metadata.txt (ExecuteQuery with the three metadata queries).
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { METADATA_QUERIES } from './queries.mjs';
import { MODEL_NAME, findModel, parseArgs, token, workspaceFrom } from './common.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const { option } = parseArgs();
const WORKSPACE_ID = workspaceFrom(option);
const outDir = resolve(option('--out') ?? resolve(here, '../packages/frontend/src/lib/advisor/fabric-iq/fixtures'));

const model = option('--id') ? { id: option('--id') } : await findModel(WORKSPACE_ID);
if (!model) throw new Error(`No semantic model named "${MODEL_NAME}" in workspace ${WORKSPACE_ID}.`);
const artifactId = model.id;

const url = 'https://api.fabric.microsoft.com/v1/mcp/fabriciq';
const bearer = token('https://api.fabric.microsoft.com');
let session;

async function post(payload) {
  const headers = {
    Authorization: `Bearer ${bearer}`,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  if (session) headers['Mcp-Session-Id'] = session;
  const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload) });
  session = res.headers.get('mcp-session-id') ?? session;
  return res;
}

async function rpc(method, params, id) {
  const res = await post({ jsonrpc: '2.0', id, method, params });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} -> HTTP ${res.status}: ${text.slice(0, 500)}`);
  const dataLine = text.split('\n').find((line) => line.startsWith('data:'));
  return JSON.parse(dataLine ? dataLine.slice(5).trim() : text);
}

const text = (response) =>
  (response.result?.content ?? []).map((part) => part.text ?? '').join('\n') || JSON.stringify(response.error ?? response.result ?? response);

await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'capture-demo', version: '1' } }, 1);
await post({ jsonrpc: '2.0', method: 'notifications/initialized' });

mkdirSync(outDir, { recursive: true });
const save = (name, content) => {
  writeFileSync(resolve(outDir, name), content);
  console.log(`${name}: ${content.length} chars`);
};

const schema = await rpc('tools/call', { name: 'GetSemanticModelSchema', arguments: { artifactId } }, 2);
save('demo-schema.txt', text(schema));
const metadata = await rpc('tools/call', { name: 'ExecuteQuery', arguments: { artifactId, daxQueries: METADATA_QUERIES, maxRows: 20 } }, 3);
save('demo-execute-metadata.txt', text(metadata));
