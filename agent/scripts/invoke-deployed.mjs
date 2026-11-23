// Calls a DEPLOYED Rayfin function as the signed-in developer, the way the app's browser client does:
// az login -> Entra token (Item.Execute.All) -> brokered exchange -> Rayfin session token -> POST /functions/<name>/invoke.
// Usage: node scripts/invoke-deployed.mjs <functionName | connector:<name>> '<json body>'   (or @<file> to read the body from a file)
// A function takes its argument object as the body; a connector takes {"operation":"executeQuery","input":{"query":"..."}}.
// Prints a compact summary of the response (never tokens).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const [name, bodyArg = '{}'] = process.argv.slice(2);
if (!name) {
  console.error("Usage: node scripts/invoke-deployed.mjs <functionName | connector:<name>> '<json body>' | @<file>");
  process.exit(2);
}
const bodyText = bodyArg.startsWith('@') ? readFileSync(bodyArg.slice(1), 'utf8') : bodyArg;
const route = name.startsWith('connector:') ? `connector-invoke/${name.slice('connector:'.length)}` : `functions/${name}/invoke`;

const deployments = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../rayfin/.deployments.json'), 'utf8'));
const dep = deployments.deployments[deployments.active];
const apiUrl = dep.fabricApiUrl.endsWith('/') ? dep.fabricApiUrl : `${dep.fabricApiUrl}/`;

// The Rayfin CLI's own sign-in (same call the local dev server uses for auto-login). The module is `_internal/auth` since 2.0.0.
const { getAuthenticatedToken } = await import('@microsoft/rayfin-cli/_internal/auth').catch(() => import('@microsoft/rayfin-cli/auth'));
const entra = (
  await getAuthenticatedToken(['https://analysis.windows.net/powerbi/api/Item.Execute.All'], { tenantId: dep.fabricTenantId })
).token;

const common = { 'X-Publishable-Key': dep.publishableKey, 'x-ms-workload-resource-moniker': dep.fabricItemId };

const brokered = await fetch(`${apiUrl}api/auth/v1/brokered/token`, {
  method: 'POST',
  headers: { authorization: `Bearer ${entra}`, ...common },
  redirect: 'error',
});
if (!brokered.ok) {
  console.error(`brokered token exchange failed: HTTP ${brokered.status}`);
  process.exit(1);
}
const session = (await brokered.json()).accessToken;

const started = Date.now();
const response = await fetch(`${apiUrl}${route}`, {
  method: 'POST',
  headers: { authorization: `Bearer ${session}`, 'content-type': 'application/json', ...common },
  body: bodyText,
  signal: AbortSignal.timeout(260_000),
});
const text = await response.text();
console.log(`HTTP ${response.status} in ${((Date.now() - started) / 1000).toFixed(1)}s, ${text.length} chars`);
try {
  const json = JSON.parse(text);
  const output = json.output ?? json;
  console.log(JSON.stringify(json.errors ?? [], null, 0).slice(0, 600));
  console.log(JSON.stringify(output).slice(0, Number(process.env.SHOW ?? 1200)));
} catch {
  console.log(text.slice(0, 800));
}
