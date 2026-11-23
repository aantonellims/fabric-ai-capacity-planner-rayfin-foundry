// Read-only checks of the demo model through the Power BI executeQueries API: row counts, every measure, a YoY query,
// a Top N query, a distinct count by category and the metadata counts the advisor reads. Prints elapsed times.
// Usage: node demo-model/verify.mjs --workspace <id> [--id <semantic model id>] [--json]
import { CHECKS, METADATA_QUERIES } from './queries.mjs';
import { MODEL_NAME, POWERBI, findModel, parseArgs, powerbi, token, workspaceFrom } from './common.mjs';

const { flag, option } = parseArgs();
const WORKSPACE_ID = workspaceFrom(option);

async function modelId() {
  const explicit = option('--id');
  if (explicit) return explicit;
  const model = await findModel(WORKSPACE_ID);
  if (!model) throw new Error(`No semantic model named "${MODEL_NAME}" in workspace ${WORKSPACE_ID}.`);
  return model.id;
}

async function run(id, query) {
  const started = performance.now();
  const res = await powerbi('POST', `/groups/${WORKSPACE_ID}/datasets/${id}/executeQueries`, {
    queries: [{ query }],
    serializerSettings: { includeNulls: true },
  });
  const ms = Math.round(performance.now() - started);
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.results?.[0]?.error) {
    return { ms, error: JSON.stringify(body.error ?? body.results?.[0]?.error ?? { status: res.status }).slice(0, 600) };
  }
  const rows = (body.results?.[0]?.tables?.[0]?.rows ?? []).map((row) =>
    Object.fromEntries(Object.entries(row).map(([key, value]) => [key.replace(/^.*\[|\]$/g, ''), value]))
  );
  return { ms, rows };
}

const id = await modelId();
token(POWERBI.resource); // fetch the token before timing, so the first query is not charged for the az call
const report = { workspaceId: WORKSPACE_ID, artifactId: id, checks: [], metadata: [] };
for (const check of CHECKS) report.checks.push({ name: check.name, ...(await run(id, check.query)) });
for (const query of METADATA_QUERIES) report.metadata.push(await run(id, query));

if (flag('--json')) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(`Model ${id} in workspace ${WORKSPACE_ID}`);
  for (const check of report.checks) {
    console.log(`\n${check.name} (${check.ms} ms)`);
    if (check.error) console.log(`  ERROR ${check.error}`);
    else for (const row of check.rows) console.log(`  ${JSON.stringify(row)}`);
  }
  console.log('\nMetadata the advisor reads');
  for (const meta of report.metadata) {
    console.log(`  (${meta.ms} ms) ${meta.error ? `ERROR ${meta.error}` : JSON.stringify(meta.rows?.[0])}`);
  }
}
