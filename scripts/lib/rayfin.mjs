// What the deployment scripts need to know about the Rayfin CLI and the Rayfin project (rayfin/rayfin.yml): which CLI to run, how it is signed in, how the connectors
// of one tenant are written into rayfin.yml, and how the receipt of `rayfin up` is read. The pieces that are text in, text out are tested in test/rayfin.test.js.
import fs from 'node:fs';
import path from 'node:path';
import { GUID, azureToken, exec, log, root } from './cli.mjs';

// The app is the root of this repository (the Rayfin project: rayfin/, packages/).
export const appDir = root;
export const rayfinConfigFile = path.join(appDir, 'rayfin', 'rayfin.yml');

// The Rayfin CLI of the project, installing the project's dependencies first when they are not there (the first run, in a fresh clone or in a notebook session).
// The install does not run the install scripts of the packages (--ignore-scripts): the deployment needs none of them, and the one that matters, keytar's, downloads a binary from
// github.com (or compiles it, with Python and a C++ compiler) and can fail the whole install. The sign-in cache of the Rayfin CLI itself (--rayfin-login, and `rayfin login` for
// the check of the deployed app: scripts/smoke.mjs) loads keytar: with --rayfin-login the install runs the scripts (--ignore-scripts=false, which also overrides an
// `ignore-scripts=true` of the user's npm configuration), and keytar must load, whether the install was made now or by an earlier run without the option.
export const KEYTAR_REBUILD = 'npm rebuild keytar --ignore-scripts=false';
export const KEYTAR_PROBLEM = [
  'keytar, the native module that the sign-in cache of the Rayfin CLI loads (it keeps the sign-in in the credential store of the operating system), does not load, and --rayfin-login (the sign-in of the Rayfin CLI itself) needs it.',
  'The usual reason is that the dependencies of the project were installed without running install scripts, which is how the deployment installs them when --rayfin-login is not given.',
  `In the project folder run: ${KEYTAR_REBUILD}`,
  '(it downloads a prebuilt binary from github.com, or builds one: that needs Python and a C++ compiler, and on Linux the libsecret library and its headers), then run again.',
  'Or leave --rayfin-login out: the Rayfin CLI is then signed in with your Azure CLI sign-in and needs no keychain.',
].join('\n');
const LOGIN_INSTALL_HINT = '--rayfin-login installs the dependencies with their install scripts, because keytar needs one: it downloads a binary from github.com, or builds one (Python, a C++ compiler, and on Linux the libsecret headers). Without --rayfin-login the install runs no install script and needs none of that.';

// Why keytar cannot be loaded in a project, as the first line that Node.js printed for it, or undefined when it loads.
export function keytarProblemIn(dir, run = exec) {
  const result = run(process.execPath, ['-e', "require('keytar')"], { cwd: dir, allowFailure: true });
  if (result.status === 0) return undefined;
  const lines = String(result.stderr ?? '').replace(/\r/g, '').split('\n').map((line) => line.trim()).filter(Boolean);
  return (lines.find((line) => /^\w*Error\b/.test(line)) ?? lines.at(-1) ?? 'it could not be loaded').slice(0, 300);
}

export function rayfinCli({ dir = appDir, run = exec, say = log, rayfinLogin = false, keytarProblem = keytarProblemIn } = {}) {
  const manifestFile = path.join(dir, 'node_modules', '@microsoft', 'rayfin-cli', 'package.json');
  if (!fs.existsSync(manifestFile)) {
    say(`\n==> Installing the app dependencies (npm ci${rayfinLogin ? '' : ' --ignore-scripts'}, a few minutes the first time)`);
    try {
      run('npm', ['ci', rayfinLogin ? '--ignore-scripts=false' : '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: dir, capture: false });
    } catch (error) {
      if (!rayfinLogin) throw error;
      throw Object.assign(new Error(`${error instanceof Error ? error.message : error}\n${LOGIN_INSTALL_HINT}`), { cause: error });
    }
  }
  const problem = rayfinLogin ? keytarProblem(dir) : undefined;
  if (problem) throw new Error(`${KEYTAR_PROBLEM}\nWhat Node.js said: ${problem}`);
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  return path.join(dir, 'node_modules', '@microsoft', 'rayfin-cli', manifest.bin.rayfin);
}

// The Rayfin CLI is authenticated with the Azure CLI sign-in, the account that creates everything else, unless --rayfin-login is used (the CLI's own `rayfin login`).
export function rayfinEnv(options, { token = () => azureToken('https://api.fabric.microsoft.com'), tenant } = {}) {
  if (options.rayfinLogin) return {};
  return { RAYFIN_TOKEN: token(), ...(tenant ? { RAYFIN_TENANT_ID: tenant } : {}) };
}

// ---------- the connectors of rayfin.yml ----------
// The Rayfin CLI writes a connector as the block below. The deployment writes the same block itself, and does not use `rayfin connector add`, because that command also
// rewrites source files of the app (packages/frontend/src/lib/connectors.ts) from the connectors it finds: the wiring of the app (both connectors, which hold no ids) stays as
// committed, and only the ids of the tenant that is deployed to go into rayfin.yml. `rayfin up --dry-run` checks the result before anything is deployed.
export const SEMANTIC_MODEL_CONNECTOR = 'fabric-semanticmodel';

export function connectorBlock({ name, workspaceId, itemId }) {
  for (const [label, value] of [['workspace id', workspaceId], ['item id', itemId]]) {
    if (!GUID.test(String(value))) throw new Error(`The ${label} of the connector "${name}" is not a GUID.`);
  }
  if (!/^[a-z][a-z0-9_]{1,40}$/.test(String(name))) throw new Error(`"${name}" is not a connector name.`);
  return [
    `  - name: ${name}`,
    `    type: ${SEMANTIC_MODEL_CONNECTOR}`,
    '    config:',
    `      workspaceId: ${String(workspaceId).toLowerCase()}`,
    `      itemId: ${String(itemId).toLowerCase()}`,
    '    auth:',
    '      type: delegated',
    '    version: "1"',
    '    operations:',
    '      - name: executeQuery',
  ];
}

const splitLines = (text) => String(text).split(/\r?\n/);
const eolOf = (text) => (/\r\n/.test(text) ? '\r\n' : '\n');
const TOP_LEVEL_KEY = /^[A-Za-z_][\w-]*:/;

// Where the top-level `connectors:` key of a rayfin.yml is: [first line, line after its block], or undefined when the file has none.
function connectorsRange(lines) {
  const start = lines.findIndex((line) => /^connectors:\s*(\[\s*\])?\s*$/.test(line));
  if (start < 0) return undefined;
  let end = start + 1;
  while (end < lines.length && !TOP_LEVEL_KEY.test(lines[end])) end++;
  return [start, end];
}

// The connectors a rayfin.yml declares, as { name, workspaceId, itemId }. Only the semantic-model connectors the deployment writes are understood; the others are ignored.
export function readConnectors(yamlText) {
  const lines = splitLines(yamlText);
  const range = connectorsRange(lines);
  if (!range) return [];
  const found = [];
  let current;
  for (const line of lines.slice(range[0] + 1, range[1])) {
    const name = /^  - name:\s*(\S+)\s*$/.exec(line);
    if (name) { current = { name: name[1] }; found.push(current); continue; }
    const field = /^\s+(workspaceId|itemId):\s*(\S+)\s*$/.exec(line);
    if (field && current) current[field[1]] = field[2].toLowerCase();
  }
  return found;
}

// The text of a rayfin.yml with exactly these connectors. An empty list removes the key. Everything else in the file is kept as it was, with its own line endings; a file with
// no connectors key gets one before `secrets:` (or at the end).
export function withConnectors(yamlText, connectors) {
  const eol = eolOf(yamlText);
  const lines = splitLines(yamlText);
  const trailing = lines.at(-1) === '';
  if (trailing) lines.pop();
  const block = connectors.length ? ['connectors:', ...connectors.flatMap((connector) => connectorBlock(connector))] : [];
  const range = connectorsRange(lines);
  if (range) lines.splice(range[0], range[1] - range[0], ...block);
  else if (block.length) {
    const secrets = lines.findIndex((line) => /^secrets:\s*$/.test(line));
    lines.splice(secrets >= 0 ? secrets : lines.length, 0, ...block);
  }
  return `${lines.join(eol)}${trailing ? eol : ''}`;
}

// The two connectors of the app, in the order they are written: FUAM (the default source of the planner) first. A source that is not given is not declared, and the app says
// that it is not connected when someone chooses it.
export function desiredConnectors({ fuam, capacityMetrics }) {
  return [
    ...(fuam?.workspaceId && fuam?.modelId ? [{ name: 'fuamcore', workspaceId: fuam.workspaceId, itemId: fuam.modelId }] : []),
    ...(capacityMetrics?.workspaceId && capacityMetrics?.modelId ? [{ name: 'capacitymetrics', workspaceId: capacityMetrics.workspaceId, itemId: capacityMetrics.modelId }] : []),
  ];
}

const sameConnector = (a, b) => a.name === b.name && a.workspaceId?.toLowerCase() === b.workspaceId?.toLowerCase() && a.itemId?.toLowerCase() === b.itemId?.toLowerCase();

// What writing the wanted connectors changes: the text to write, or undefined when rayfin.yml already has exactly them.
export function planConnectors(yamlText, wanted) {
  const current = readConnectors(yamlText);
  if (current.length === wanted.length && wanted.every((connector) => current.some((existing) => sameConnector(existing, connector)))) return undefined;
  return withConnectors(yamlText, wanted);
}

// ---------- the hosting URL ----------
// The Rayfin CLI adds the hosting URL of the deployment to allowedRedirectUris in the tracked rayfin.yml. That value belongs to one deployment, so the file is put back when
// it is the only change; the next `rayfin up` adds it again. Returns the text to restore, or undefined when there is nothing to restore or the file changed in any other way.
export function withoutHostingUrls(before, after) {
  if (before === after) return undefined;
  const original = before.split(/\r?\n/);
  const added = [];
  let matched = 0;
  for (const line of after.split(/\r?\n/)) {
    if (matched < original.length && line === original[matched]) matched++;
    else added.push(line);
  }
  return matched === original.length && added.length && added.every((line) => /^\s*-\s+https:\/\/\S+\s*$/.test(line)) ? before : undefined;
}

// ---------- the receipt of `rayfin up` ----------
export const readDeploymentRecord = (dir = appDir) => JSON.parse(fs.readFileSync(path.join(dir, 'rayfin', '.deployments.json'), 'utf8'));

// The project's deployment record keeps one entry per workspace the app was deployed to; this is the one of this item in this workspace.
export function recordedDeployment(record, itemName, workspaceId) {
  return Object.values(record?.deployments ?? {}).find((deployment) => deployment.itemName === itemName
    && (!workspaceId || !deployment.fabricWorkspaceId || deployment.fabricWorkspaceId === workspaceId));
}

// The Rayfin receipt names the item it created; older CLI output only has it in the project's deployment record.
export function receiptItemId(receipt, itemName, readRecord = readDeploymentRecord, workspaceId) {
  const direct = receipt?.deployment?.fabricItemId ?? receipt?.deployment?.itemId;
  if (GUID.test(String(direct))) return direct;
  try {
    const match = recordedDeployment(readRecord(), itemName, workspaceId);
    if (GUID.test(String(match?.fabricItemId))) return match.fabricItemId;
  } catch { /* the record is optional */ }
  return undefined;
}

// How a client reaches the deployed app: its API URL and publishable key, from the receipt or else the deployment record. Neither is a secret (the browser is given both),
// but they are kept with the rest of the private state.
export function appConnection(receipt, { itemName, workspaceId }, readRecord = readDeploymentRecord) {
  const direct = receipt?.deployment ?? {};
  let recorded = {};
  try { recorded = recordedDeployment(readRecord(), itemName, workspaceId) ?? {}; } catch { /* the record is optional */ }
  const text = (...values) => values.find((value) => typeof value === 'string' && value.trim())?.trim();
  return { apiUrl: text(direct.fabricApiUrl, direct.apiUrl, recorded.fabricApiUrl), publishableKey: text(direct.publishableKey, recorded.publishableKey) };
}

// Rayfin remembers the last deployment in the project; once its item is gone that record only misleads the next `rayfin up`.
export function forgetRayfinRecord(itemId, file = path.join(appDir, 'rayfin', '.deployments.json')) {
  if (!itemId || !fs.existsSync(file)) return false;
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  const kept = Object.fromEntries(Object.entries(record.deployments ?? {}).filter(([, deployment]) => deployment.fabricItemId !== itemId));
  if (Object.keys(kept).length === Object.keys(record.deployments ?? {}).length) return false;
  if (Object.keys(kept).length) fs.writeFileSync(file, JSON.stringify({ ...record, deployments: kept, active: kept[record.active] ? record.active : Object.keys(kept)[0] }, null, 2));
  else fs.rmSync(file, { force: true });
  return true;
}
