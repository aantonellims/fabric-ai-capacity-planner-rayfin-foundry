// Shared helpers for the demo-model scripts: az CLI tokens (never printed), Fabric and Power BI REST calls, model lookup.
import { execSync } from 'node:child_process';

// The workspace the scripts work in. It is always named by the person (--workspace <id>, the GUID after /groups/ in its address in Fabric), so that nothing is ever written to a workspace nobody chose.
export function workspaceFrom(option) {
  const id = option('--workspace');
  if (!id || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) {
    console.error('Give the workspace with --workspace <id>: the GUID after /groups/ in its address in Fabric.');
    process.exit(1);
  }
  return id;
}
export const MODEL_NAME = 'Contoso Retail (AI CU demo)';
export const FABRIC = { base: 'https://api.fabric.microsoft.com/v1', resource: 'https://api.fabric.microsoft.com' };
export const POWERBI = { base: 'https://api.powerbi.com/v1.0/myorg', resource: 'https://analysis.windows.net/powerbi/api' };

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function parseArgs(argv = process.argv.slice(2)) {
  return {
    flag: (name) => argv.includes(name),
    option: (name) => {
      const at = argv.indexOf(name);
      return at >= 0 ? argv[at + 1] : undefined;
    },
  };
}

const tokens = new Map();
export function token(resource) {
  if (!tokens.has(resource)) {
    const out = execSync(`az account get-access-token --resource ${resource} --query accessToken -o tsv`, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    tokens.set(resource, out.trim());
  }
  return tokens.get(resource);
}

export async function call(api, method, path, body) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${api.base}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token(api.resource)}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (res.status === 429 && attempt < 6) {
      await sleep((Number(res.headers.get('retry-after')) || 5) * 1000);
      continue;
    }
    return res;
  }
}
export const fabric = (method, path, body) => call(FABRIC, method, path, body);
export const powerbi = (method, path, body) => call(POWERBI, method, path, body);

export async function fail(res, what) {
  const text = await res.text();
  throw new Error(`${what} failed: HTTP ${res.status} ${text.slice(0, 3000)}`);
}

/** Finds the demo semantic model by display name in the workspace (undefined when it does not exist). */
export async function findModel(workspaceId) {
  const matches = [];
  let continuation;
  do {
    const query = continuation ? `?continuationToken=${encodeURIComponent(continuation)}` : '';
    const res = await fabric('GET', `/workspaces/${workspaceId}/semanticModels${query}`);
    if (!res.ok) await fail(res, 'list semantic models');
    const page = await res.json();
    matches.push(...page.value.filter((item) => item.displayName === MODEL_NAME));
    continuation = page.continuationToken;
  } while (continuation);
  if (matches.length > 1) throw new Error(`Found ${matches.length} semantic models named "${MODEL_NAME}"; remove the extra ones first.`);
  return matches[0];
}
