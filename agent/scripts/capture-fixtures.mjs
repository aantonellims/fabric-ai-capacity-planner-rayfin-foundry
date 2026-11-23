// Captures real Fabric IQ MCP outputs as text fixtures (the same text the app's fabricIq function returns).
// Usage: node scripts/capture-fixtures.mjs <outDir>
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const outDir = resolve(process.argv[2] ?? './fixtures');
mkdirSync(outDir, { recursive: true });
const url = 'https://api.fabric.microsoft.com/v1/mcp/fabriciq';
const token = execFileSync('az', ['account', 'get-access-token', '--resource', 'https://api.fabric.microsoft.com', '--query', 'accessToken', '-o', 'tsv'], {
  encoding: 'utf8',
  shell: process.platform === 'win32',
}).trim();

let session;
async function rpc(method, params, id) {
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
  if (session) headers['Mcp-Session-Id'] = session;
  const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) });
  session = res.headers.get('mcp-session-id') ?? session;
  const text = await res.text();
  const dataLine = text.split('\n').find((l) => l.startsWith('data:'));
  return JSON.parse(dataLine ? dataLine.slice(5).trim() : text);
}
await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'capture', version: '1' } }, 1);
await fetch(url, {
  method: 'POST',
  headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'Mcp-Session-Id': session },
  body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
});

const text = (r) => (r.result?.content ?? []).map((c) => c.text ?? '').join('\n') || JSON.stringify(r.error ?? r.result ?? r);
const save = (name, content) => {
  writeFileSync(resolve(outDir, name), content);
  console.log(`${name}: ${content.length} chars`);
};

const metrics = 'fab1c00d-0000-4000-8000-00000000000d';
let id = 2;
save('discover-artifacts.txt', text(await rpc('tools/call', { name: 'DiscoverArtifacts', arguments: { searchQuery: 'FUAM_Core_SM' } }, id++)));
save('schema-capacity-metrics.txt', text(await rpc('tools/call', { name: 'GetSemanticModelSchema', arguments: { artifactId: metrics } }, id++)));
const queries = [
  'EVALUATE ROW("tables", COUNTROWS(INFO.VIEW.TABLES()), "import", COALESCE(COUNTROWS(FILTER(INFO.VIEW.TABLES(), [StorageMode] = "Import")), 0), "directQuery", COALESCE(COUNTROWS(FILTER(INFO.VIEW.TABLES(), [StorageMode] = "DirectQuery")), 0), "dual", COALESCE(COUNTROWS(FILTER(INFO.VIEW.TABLES(), [StorageMode] = "Dual")), 0), "directLake", COALESCE(COUNTROWS(FILTER(INFO.VIEW.TABLES(), [StorageMode] = "Direct Lake")), 0), "calcTables", COALESCE(COUNTROWS(FILTER(INFO.VIEW.TABLES(), NOT ISBLANK([Expression]) && ISBLANK([CalculationGroupPrecedence]))), 0), "calcGroups", COALESCE(COUNTROWS(FILTER(INFO.VIEW.TABLES(), NOT ISBLANK([CalculationGroupPrecedence]))), 0))',
  'EVALUATE ROW("relationships", COUNTROWS(INFO.VIEW.RELATIONSHIPS()), "manyToMany", COALESCE(COUNTROWS(FILTER(INFO.VIEW.RELATIONSHIPS(), [FromCardinality] = "Many" && [ToCardinality] = "Many")), 0), "bidirectional", COALESCE(COUNTROWS(FILTER(INFO.VIEW.RELATIONSHIPS(), [CrossFilteringBehavior] = "BothDirections")), 0), "inactive", COALESCE(COUNTROWS(FILTER(INFO.VIEW.RELATIONSHIPS(), NOT [IsActive])), 0))',
  'EVALUATE ROW("columns", COUNTROWS(INFO.VIEW.COLUMNS()), "calculatedColumns", COALESCE(COUNTROWS(FILTER(INFO.VIEW.COLUMNS(), [Type] = "Calculated")), 0), "measures", COUNTROWS(INFO.VIEW.MEASURES()), "measuresWithExpression", COALESCE(COUNTROWS(FILTER(INFO.VIEW.MEASURES(), NOT ISBLANK([Expression]))), 0))',
];
save('execute-metadata.txt', text(await rpc('tools/call', { name: 'ExecuteQuery', arguments: { artifactId: metrics, daxQueries: queries, maxRows: 20 } }, id++)));
save('execute-error.txt', text(await rpc('tools/call', { name: 'ExecuteQuery', arguments: { artifactId: metrics, daxQueries: ['EVALUATE NoSuchTable'], maxRows: 20 } }, id++)));
save('value-search.txt', text(await rpc('tools/call', { name: 'ValueSearch', arguments: { artifactId: metrics, searchTerms: ['capacity001', 'Premium'] } }, id++)));
save('schema-bad-artifact.txt', text(await rpc('tools/call', { name: 'GetSemanticModelSchema', arguments: { artifactId: '00000000-0000-0000-0000-000000000000' } }, id++)));
