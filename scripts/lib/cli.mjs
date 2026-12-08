import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GUID, assertShellSafe, usesShell } from './validate.mjs';

export { GUID };
export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// Whether this module is the script that Node was started with. Node resolves symbolic links in import.meta.url but not in process.argv[1], so comparing
// the two as written is false in a folder that is (or is below) a link, such as the temporary folder of macOS, and the script would silently do nothing
// and exit 0. They are compared by their real paths.
export function isMain(moduleUrl, entry = process.argv[1]) {
  if (!entry) return false;
  const own = fileURLToPath(moduleUrl);
  try {
    return fs.realpathSync.native(entry) === fs.realpathSync.native(own);
  } catch {
    return path.resolve(entry) === own;
  }
}

// For the command line of a batch shim (see validate.mjs: nothing that cmd.exe reads as more than text gets this far). Parentheses must be quoted too: az.cmd expands %* inside an
// IF (...) block, where an unquoted ")" ends the block early. An empty argument is kept as "".
const quote = (value) => (value === '' || /[\s()]/.test(value) ? `"${value}"` : value);

// A failure is shown to a person and may be pasted into a report: a token or a password that a tool printed with its error never gets that far.
const SECRET_PATTERNS = [
  [/\beyJ[\w-]{8,}\.[\w-]{8,}(?:\.[\w-]*)?/g, '[token hidden]'],
  [/\bBearer\s+[\w.~+/=-]{16,}/gi, 'Bearer [token hidden]'],
  [/("(?:password|secret|secretText|clientSecret|client_secret|accessToken|access_token|refreshToken|refresh_token|token)"\s*:\s*")(?:[^"\\]|\\.)*(")/gi, '$1[hidden]$2'],
];
export const hideSecrets = (text) => SECRET_PATTERNS.reduce((out, [pattern, replacement]) => out.replace(pattern, replacement), String(text ?? ''));

const linesOf = (text) => String(text ?? '').replace(/\r/g, '').split('\n').filter((line) => line.trim());

// The error in the JSON a tool writes to stdout: {"status":"error","error":"…","hint":"…"} is how the Rayfin CLI fails with --json.
function jsonFailure(stdout) {
  const text = String(stdout ?? '');
  const documents = [...text.split('\n').reverse().map((line) => line.trim()).filter((line) => line.startsWith('{')), ...(text.includes('{') ? [text.slice(text.indexOf('{'))] : [])];
  for (const document of documents) {
    let parsed;
    try { parsed = JSON.parse(document); } catch { continue; }
    const message = typeof parsed?.error === 'string' ? parsed.error : (parsed?.error?.message ?? parsed?.message);
    if (typeof message === 'string' && message.trim()) return [hideSecrets(message.trim()).slice(0, 1500), typeof parsed.hint === 'string' ? parsed.hint.trim() : ''].filter(Boolean).join('\n');
  }
  return undefined;
}

// Why a command failed. Most tools say so on stderr, and the last lines of it are used (warnings left out). The Rayfin CLI with --json says it on stdout and leaves stderr
// empty, so a failure of `rayfin up` used to show only "failed (exit 1)": with nothing useful on stderr, the error of the JSON on stdout is shown, else the last lines of stdout.
export function failureDetail({ stdout, stderr } = {}) {
  const fromStderr = linesOf(stderr).filter((line) => !/^WARNING/.test(line)).slice(-12);
  return hideSecrets(fromStderr.length ? fromStderr.join('\n') : (jsonFailure(stdout) ?? linesOf(stdout).slice(-12).map((line) => hideSecrets(line).slice(0, 300)).join('\n')));
}

// Runs a program and waits for it. Only the batch shims of Windows (az.cmd, npm.cmd, see usesShell) go through cmd.exe, as one command line whose every part has been checked and
// quoted (the command too: a path can have a space); everything else, node.exe included, is started directly and gets its arguments exactly as they are, so nothing in them can be
// read as a command. `platform` and `spawn` are for the tests.
export function exec(command, args, { cwd = root, input, env, capture = true, allowFailure = false, platform = process.platform, spawn = spawnSync } = {}) {
  const viaShell = usesShell(command, platform);
  if (viaShell) assertShellSafe([command, ...args]);
  const result = spawn(viaShell ? [command, ...args].map(quote).join(' ') : command, viaShell ? [] : args, {
    cwd, input, env: { ...process.env, ...env }, encoding: 'utf8', shell: viaShell,
    stdio: [input === undefined ? 'inherit' : 'pipe', capture ? 'pipe' : 'inherit', capture ? 'pipe' : 'inherit'],
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0 && !allowFailure) {
    const detail = failureDetail(result);
    throw Object.assign(new Error(`${command} ${args.slice(0, 3).join(' ')} failed (exit ${result.status}).\n${detail}`), { status: result.status, detail });
  }
  return result;
}

export const az = (args, options) => exec('az', args, options);
export const azJson = (args, options) => JSON.parse(az([...args, '-o', 'json'], options).stdout || 'null');
export const azTsv = (args, options) => az([...args, '-o', 'tsv'], options).stdout.trim();
export const log = (message) => console.log(message);
export const step = (message) => log(`\n==> ${message}`);
// OData string literal for $filter expressions (single quotes are doubled).
export const odataString = (value) => `'${String(value).replace(/'/g, "''")}'`;
export const sleep = async (ms) => { await new Promise((resolve) => setTimeout(resolve, ms)); };
const blockingSleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// Runs a call that can fail for a moment (another az process holding the token cache, a network blip, a service asking to wait) again, up to `attempts` times in all,
// waiting a little longer each time; the last error is kept. `retryable` can say that an error will not change by being asked again.
export function withAttempts(work, { attempts = 3, wait = blockingSleep, retryable = () => true } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      return work();
    } catch (error) {
      if (attempt >= attempts || !retryable(error)) throw error;
      wait(2000 * attempt);
    }
  }
}

// A token request can fail for a moment; a few attempts hide that.
export function azureToken(resource, { attempts = 3, wait = blockingSleep, read = azTsv } = {}) {
  return withAttempts(() => read(['account', 'get-access-token', '--resource', resource, '--query', 'accessToken']), { attempts, wait });
}

// ---------- the tenant of the Azure CLI ----------
// The tenant the Azure CLI is signed in to now: that of its default subscription.
export const activeTenant = () => azTsv(['account', 'show', '--query', 'tenantId']);
export const sameTenant = (left, right) => String(left ?? '').trim().toLowerCase() === String(right ?? '').trim().toLowerCase();
export const tenantLogin = (tenant) => `az login --tenant ${tenant}`;
// An `az login` adds an account to the profile and makes it the default; it does not remove the earlier one, so selecting the subscription of the deployment again is
// usually all it takes to go back, and needs no browser.
export const tenantSelect = (subscription) => `az account set --subscription ${subscription}`;

// An `az login` in any terminal changes the sign-in of every az command of the user. When it moves to another tenant while a deployment runs, or between two runs, the tokens
// for Fabric and Microsoft Graph and every az command go to that tenant, which answers "not found" for things that exist (a workspace that was created a minute before, an
// app registration). This stops with the cause, before the next call is made. Nothing is checked for an environment that has no recorded tenant yet.
export function ensureTenant(expected, { environment, subscription, read = activeTenant } = {}) {
  if (!expected) return;
  const current = String(read() ?? '').trim();
  if (!current || sameTenant(current, expected)) return;
  throw Object.assign(new Error([
    `The Azure CLI is signed in to the tenant ${current}, but ${environment ? `the environment "${environment}"` : 'this deployment'} belongs to the tenant ${expected}.`,
    'An "az login" in this terminal or in another one changes the tenant of every az command and of the tokens used for Fabric and Microsoft Graph, which then answer "not found". Go back to the right tenant and run the same command again (it continues where it stopped).',
    ...(subscription ? [`If "az account list" still shows the subscription ${subscription}, this selects it again:`, `  ${tenantSelect(subscription)}`, 'Otherwise sign in again:'] : ['Sign in again:']),
    `  ${tenantLogin(expected)}`,
  ].join('\n')), { code: 'TENANT_CHANGED' });
}

// A step that fails while the sign-in has moved to another tenant fails with whatever that tenant answers ("workspace not found", "does not exist", "could not authenticate"),
// which hides the cause. Called with the error of a failed step and the check above: when the check finds the tenant changed, that is what is reported, with how the step
// failed under it; otherwise (or when the check itself cannot tell) the original error is thrown unchanged. Never returns.
export function explainFailure(error, check) {
  if (error?.code === 'TENANT_CHANGED') throw error;
  try {
    check();
  } catch (changed) {
    if (changed?.code !== 'TENANT_CHANGED') throw error;
    const failed = String(error?.message ?? error).replace(/\r/g, '').split('\n').filter((line) => line.trim()).slice(0, 3).map((line) => `  ${line.trim().slice(0, 300)}`).join('\n');
    throw Object.assign(new Error(`${changed.message}${failed ? `\n\nThe step that stopped had failed with:\n${failed}` : ''}`), { code: 'TENANT_CHANGED', cause: error });
  }
  throw error;
}

// ---------- Azure Resource Manager REST ----------
// One call to management.azure.com with a token of the signed-in account. The body is the text of the request: it never goes through a command line (so no shell reads it).
export async function arm(method, url, body, { token = azureToken('https://management.azure.com/'), timeoutMs = 60_000, request = fetch } = {}) {
  const response = await request(url, {
    method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let json; try { json = JSON.parse(text); } catch { json = text; }
  return { status: response.status, json };
}

// ---------- Fabric REST ----------
// Reads and deletes are repeated when the network drops or Fabric asks to wait (429, 503, 504); a request that creates something is not,
// because it may have succeeded: the deployment finds what it created by name when it is run again. The catalog search is a POST that only reads, so it is repeated too.
const REPEATABLE = new Set(['GET', 'HEAD', 'DELETE']);
const READS_BY_POST = new Set(['/catalog/search']);
export async function fabric(method, route, body, { token = azureToken('https://api.fabric.microsoft.com'), attempts = 3, wait = sleep, timeoutMs = 60_000 } = {}) {
  for (let attempt = 1; ; attempt++) {
    const repeat = (REPEATABLE.has(method) || (method === 'POST' && READS_BY_POST.has(route))) && attempt < attempts;
    let response;
    try {
      response = await fetch(`https://api.fabric.microsoft.com/v1${route}`, {
        method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      if (repeat) { await wait(2000 * attempt); continue; }
      throw new Error(`Fabric ${method} ${route} got no answer (${error?.cause?.code ?? error?.cause?.message ?? error?.message}).`);
    }
    if (repeat && [429, 503, 504].includes(response.status)) {
      await wait(Math.min(30, Number(response.headers.get('retry-after')) || 2 * attempt) * 1000);
      continue;
    }
    const text = await response.text();
    let json; try { json = JSON.parse(text); } catch { json = text; }
    // A long-running operation (202) says where to ask about it and when: kept only when the answer carries them.
    const operationId = response.headers.get('x-ms-operation-id');
    const retryAfter = Number(response.headers.get('retry-after'));
    return { status: response.status, json, ...(operationId ? { operationId } : {}), ...(Number.isFinite(retryAfter) && response.headers.get('retry-after') ? { retryAfter } : {}) };
  }
}

// ---------- state (git-ignored) ----------
export function statePaths(environment) {
  const dir = path.join(root, 'infra', '.deployment', environment);
  return { dir, file: path.join(dir, 'state.json') };
}
export function loadState(environment) {
  const { file } = statePaths(environment);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
}
export function saveState(environment, state) {
  const { dir, file } = statePaths(environment);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(state, null, 2), { mode: 0o600 });
}
// Environments that have recorded state here, so a mistyped --environment can say which ones exist.
export function recordedEnvironments() {
  const base = path.dirname(statePaths('x').dir);
  if (!fs.existsSync(base)) return [];
  return fs.readdirSync(base, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(base, entry.name, 'state.json')))
    .map((entry) => entry.name).sort();
}
