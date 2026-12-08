import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { azureToken, ensureTenant, exec, explainFailure, fabric, failureDetail, hideSecrets, isMain, withAttempts } from '../scripts/lib/cli.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

// Makes a link to the repository (a directory junction on Windows, which needs no privilege, a symbolic link elsewhere), works with it, and takes the link away
// without ever following it: removing the folder that holds it is only done once the link itself is gone.
function throughLink(work) {
  const holder = mkdtempSync(join(tmpdir(), 'cup-link-'));
  const link = join(holder, 'repo');
  symlinkSync(repoRoot, link, 'junction');
  try {
    return work(link);
  } finally {
    let gone = false;
    try {
      try { unlinkSync(link); } catch { rmdirSync(link); }
      gone = true;
    } catch { /* the link stays, and so does its folder: nothing is removed through it */ }
    if (gone) rmSync(holder, { recursive: true, force: true });
    assert.ok(existsSync(join(repoRoot, 'package.json')), 'the repository itself was not touched');
  }
}

test('a script started through a link to its folder (the temporary folder of macOS is one) runs, instead of silently doing nothing and exiting 0', () => {
  throughLink((link) => {
    const self = fileURLToPath(import.meta.url);
    assert.equal(isMain(import.meta.url, self), true);
    assert.equal(isMain(import.meta.url, join(link, 'test', 'exec.test.js')), true, 'the same file through the link');
    assert.equal(isMain(import.meta.url, join(repoRoot, 'package.json')), false, 'another file is not the entry point');
    assert.equal(isMain(import.meta.url, ''), false, 'no entry point at all (for example in a REPL)');
    assert.equal(isMain(import.meta.url, null), false);
    assert.equal(isMain(import.meta.url, join(repoRoot, 'test', 'no-such-file.js')), false, 'a file that does not exist');

    // Every script that ends with "if it is the entry point, run" must run through the link: --help prints its usage.
    for (const script of ['preflight', 'deploy', 'provision', 'deploy-rayfin', 'smoke', 'teardown', 'deploy-agents']) {
      const result = spawnSync(process.execPath, [join(link, 'scripts', `${script}.mjs`), '--help'], { cwd: tmpdir(), encoding: 'utf8', timeout: 60_000 });
      assert.equal(result.status, 0, `${script}.mjs: ${result.stderr}`);
      assert.match(result.stdout, /Usage/i, `${script}.mjs printed nothing when it was started through a link`);
    }
  });
});

test('a token request is repeated when az fails for a moment, and the last error is kept', () => {
  const waits = [];
  let calls = 0;
  const token = azureToken('https://example.invalid', { wait: (ms) => waits.push(ms), read: () => { if (++calls < 3) throw new Error('az: token cache is locked'); return 'the-token'; } });
  assert.equal(token, 'the-token');
  assert.deepEqual(waits, [2000, 4000]);
  assert.throws(() => azureToken('https://example.invalid', { wait: () => {}, read: () => { throw new Error('not signed in'); } }), /not signed in/);
});

// fabric() with a scripted fetch: each entry is a response to give or an error to throw.
async function withFetch(script, work) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push(`${init.method} ${url.replace('https://api.fabric.microsoft.com/v1', '')}`);
    const next = script.shift();
    if (next instanceof Error) throw next;
    return new Response(next.body ?? '', { status: next.status, headers: next.headers });
  };
  try { return await work(calls); } finally { globalThis.fetch = original; }
}
const noWait = () => Promise.resolve();
const dropped = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) });

test('reads are repeated when the network drops or Fabric asks to wait, and parsed when they succeed', async () => {
  await withFetch([dropped(), { status: 503, headers: { 'retry-after': '1' } }, { status: 200, body: '{"value":[1,2]}' }], async (calls) => {
    const waits = [];
    const result = await fabric('GET', '/capacities', undefined, { token: 't', wait: async (ms) => { waits.push(ms); } });
    assert.deepEqual(result, { status: 200, json: { value: [1, 2] } });
    assert.equal(calls.length, 3);
    assert.deepEqual(waits, [2000, 1000]);
  });
  await withFetch([{ status: 200, body: 'not json' }], async () => {
    assert.deepEqual(await fabric('GET', '/x', undefined, { token: 't', wait: noWait }), { status: 200, json: 'not json' });
  });
});

test('a failure that does not clear is reported with its cause, and a request that creates something is never repeated', async () => {
  await withFetch([dropped(), dropped(), dropped()], async (calls) => {
    await assert.rejects(fabric('GET', '/workspaces', undefined, { token: 't', wait: noWait }), /Fabric GET \/workspaces got no answer \(ECONNRESET\)/);
    assert.equal(calls.length, 3);
  });
  await withFetch([dropped(), { status: 201, body: '{}' }], async (calls) => {
    await assert.rejects(fabric('POST', '/workspaces', { displayName: 'x' }, { token: 't', wait: noWait }), /Fabric POST \/workspaces got no answer/);
    assert.equal(calls.length, 1, 'the workspace may have been created, so nothing is sent twice');
  });
  await withFetch([{ status: 429 }], async (calls) => {
    assert.equal((await fabric('POST', '/workspaces', {}, { token: 't', wait: noWait })).status, 429, 'an answer is returned as it is, for the caller to judge');
    assert.equal(calls.length, 1);
  });
  await withFetch([{ status: 503 }, { status: 503 }, { status: 503 }], async (calls) => {
    assert.equal((await fabric('DELETE', '/workspaces/x', undefined, { token: 't', wait: noWait })).status, 503, 'the last answer is returned after the last attempt');
    assert.equal(calls.length, 3);
  });
});

test('the catalog search is a POST that only reads, so a dropped connection is retried', async () => {
  await withFetch([dropped(), { status: 200, body: '{"value":[]}' }], async (calls) => {
    assert.deepEqual(await fabric('POST', '/catalog/search', { search: 'x' }, { token: 't', wait: noWait }), { status: 200, json: { value: [] } });
    assert.deepEqual(calls, ['POST /catalog/search', 'POST /catalog/search']);
  });
});

test('an operation that Fabric starts in the background is returned with where to ask about it and when, and an answer without those headers is as it was', async () => {
  await withFetch([{ status: 202, headers: { 'x-ms-operation-id': 'op-1', 'retry-after': '3' } }], async () => {
    assert.deepEqual(await fabric('POST', '/workspaces/w/items/i/getDefinition', undefined, { token: 't', wait: noWait }), { status: 202, json: '', operationId: 'op-1', retryAfter: 3 });
  });
  await withFetch([{ status: 200, body: '{}' }], async () => {
    assert.deepEqual(await fabric('GET', '/x', undefined, { token: 't', wait: noWait }), { status: 200, json: {} });
  });
});

test('a command whose path contains spaces runs, with arguments that contain spaces', () => {
  // "C:\Program Files\nodejs\node.exe" is how most Windows machines start every deployment script.
  const dir = mkdtempSync(join(tmpdir(), 'cup exec '));
  const windows = process.platform === 'win32';
  const script = join(dir, windows ? 'print args.cmd' : 'print-args.sh');
  try {
    writeFileSync(script, windows ? '@echo off\r\necho %~1\r\necho %~2\r\n' : '#!/bin/sh\necho "$1"\necho "$2"\n', { mode: 0o700 });
    const result = exec(script, ['first argument', 'second']);
    assert.deepEqual(result.stdout.trim().split(/\r?\n/), ['first argument', 'second']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a failing command reports its exit code and the last lines of its error, without the warnings', () => {
  const failing = [process.execPath, ['-e', "console.error('WARNING: ignore me'); console.error('the real reason'); process.exit(3)"]];
  assert.throws(() => exec(...failing), /failed \(exit 3\)\.\nthe real reason$/);
  const tolerated = exec(failing[0], failing[1], { allowFailure: true });
  assert.equal(tolerated.status, 3);
});

// A command that fails the way each tool does: SCENARIO says which. It sets the exit code instead of exiting, so that nothing it wrote is lost.
function failingTool(work) {
  const dir = mkdtempSync(join(tmpdir(), 'cup-fail-'));
  const script = join(dir, 'fail.cjs');
  writeFileSync(script, `
    const out = (text) => process.stdout.write(text + '\\n');
    const err = (text) => process.stderr.write(text + '\\n');
    const scenario = process.env.SCENARIO;
    if (scenario === 'rayfin') out(JSON.stringify({ status: 'error', error: 'Workspace not found in this tenant', hint: 'Sign in to the tenant of the workspace', steps: { a: 1 } }));
    if (scenario === 'noise') { out('npm notice a banner'); out(JSON.stringify({ status: 'error', error: 'the real error' })); out('a trailing line'); }
    if (scenario === 'pretty') out(JSON.stringify({ status: 'error', error: { message: 'nested message' } }, null, 2));
    if (scenario === 'warnings') { err('WARNING: ignore me'); out(JSON.stringify({ status: 'error', error: 'only on stdout' })); }
    if (scenario === 'stderr-wins') { err('the reason on stderr'); out(JSON.stringify({ status: 'error', error: 'not this one' })); }
    if (scenario === 'text') for (let i = 1; i <= 15; i++) out('line ' + i);
    if (scenario === 'nothing') err('WARNING: only a warning');
    if (scenario === 'secrets-json') out(JSON.stringify({ status: 'error', error: 'rejected eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlMTIz and more' }));
    if (scenario === 'secrets-text') { out('{"displayName": "x", "password": "hunter2-hunter2", "token": "abc"}'); out('x'.repeat(500)); }
    if (scenario === 'secrets-stderr') err('request failed: Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789 was refused');
    if (scenario === 'secrets-long') out('payload: {"password": "' + 'p'.repeat(400) + '"}');
    if (scenario === 'secrets-escaped') out('payload: {"password": "ab' + String.fromCharCode(92) + '"cd-secret-tail", "name": "kept"}');
    process.exitCode = 1;
  `);
  try { return work((scenario, options = {}) => exec(process.execPath, [script], { ...options, env: { SCENARIO: scenario } })); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('a failed command says why, also when the reason is only on stdout, as with the Rayfin CLI --json', () => {
  failingTool((run) => {
    // {"status":"error","error":…} on stdout and nothing on stderr: this used to be reported as "failed (exit 1)." and nothing more.
    assert.throws(() => run('rayfin'), (error) => {
      assert.match(error.message, /fail\.cjs failed \(exit 1\)\.\nWorkspace not found in this tenant\nSign in to the tenant of the workspace$/);
      assert.equal(error.status, 1);
      assert.equal(error.detail, 'Workspace not found in this tenant\nSign in to the tenant of the workspace');
      return true;
    });
    for (const [scenario, expected] of [['noise', 'the real error'], ['pretty', 'nested message'], ['warnings', 'only on stdout']]) {
      assert.throws(() => run(scenario), (error) => error.detail === expected, scenario);
    }
    assert.throws(() => run('stderr-wins'), (error) => error.detail === 'the reason on stderr', 'what stderr says comes first');
    assert.throws(() => run('text'), (error) => error.detail === Array.from({ length: 12 }, (_, index) => `line ${index + 4}`).join('\n'), 'else the last lines of stdout');
    assert.throws(() => run('nothing'), (error) => error.detail === '' && /failed \(exit 1\)\.\n$/.test(error.message), 'a warning is not a reason');
    assert.equal(run('rayfin', { allowFailure: true }).status, 1, 'a failure that is allowed is still returned, not thrown');
  });
});

test('what a failed command printed never shows a token or a password', () => {
  failingTool((run) => {
    for (const [scenario, hidden, shown] of [
      ['secrets-json', 'eyJhbGciOiJSUzI1NiJ9', 'rejected [token hidden] and more'],
      ['secrets-text', 'hunter2-hunter2', '"password": "[hidden]"'],
      ['secrets-stderr', 'abcdefghijklmnopqrstuvwxyz0123456789', 'Bearer [token hidden] was refused'],
    ]) {
      assert.throws(() => run(scenario), (error) => !error.message.includes(hidden) && error.message.includes(shown), scenario);
    }
    assert.throws(() => run('secrets-text'), (error) => !error.message.includes('x'.repeat(301)), 'a very long line is cut');
    // Hidden before the line is cut: a value longer than the cut would otherwise lose its closing quote, and with it the match, and show 270 characters of the password.
    assert.throws(() => run('secrets-long'), (error) => !error.message.includes('ppppp') && error.detail === 'payload: {"password": "[hidden]"}', 'a long secret');
    assert.throws(() => run('secrets-escaped'), (error) => !error.message.includes('cd-secret-tail') && error.detail === 'payload: {"password": "[hidden]", "name": "kept"}', 'a quote inside the secret');
  });
  assert.equal(hideSecrets('{"password":"p4ss-w0rd","name":"keep"}'), '{"password":"[hidden]","name":"keep"}');
  assert.equal(failureDetail({ stdout: '', stderr: 'WARNING: a\n\nERROR: b\n' }), 'ERROR: b');
  assert.equal(failureDetail(), '');
});

test('a call that fails for a moment is repeated, one that will not change is not, and the last error is kept', () => {
  const waits = [];
  let calls = 0;
  assert.equal(withAttempts(() => { if (++calls < 3) throw new Error('busy'); return 'done'; }, { wait: (ms) => waits.push(ms) }), 'done');
  assert.deepEqual(waits, [2000, 4000]);

  calls = 0;
  assert.throws(() => withAttempts(() => { calls++; throw new Error(`failed ${calls}`); }, { attempts: 2, wait: () => {} }), /failed 2/);
  assert.equal(calls, 2);

  calls = 0;
  assert.throws(() => withAttempts(() => { calls++; throw new Error('403 Forbidden'); }, { wait: () => { throw new Error('must not wait'); }, retryable: (error) => !/403/.test(error.message) }), /403 Forbidden/);
  assert.equal(calls, 1, 'an answer that asking again cannot change is given at once');
});

test('a sign-in to another tenant stops the deployment with the command that fixes it, and nothing is checked before a tenant is recorded', () => {
  const recorded = '11111111-2222-4333-8444-555555555555';
  const other = '99999999-8888-4777-8666-555555555555';
  let reads = 0;
  const read = (tenant) => () => { reads++; return `${tenant}\n`; };
  assert.doesNotThrow(() => ensureTenant(recorded, { environment: 'envx', read: read(recorded) }));
  assert.doesNotThrow(() => ensureTenant(recorded, { environment: 'envx', read: read(recorded.toUpperCase()) }), 'the case of a GUID does not matter');
  assert.throws(() => ensureTenant(recorded, { environment: 'envx', read: read(other) }), (error) => {
    assert.match(error.message, new RegExp(`signed in to the tenant ${other}, but the environment "envx" belongs to the tenant ${recorded}`));
    assert.match(error.message, /"az login" in this terminal or in another one[^]*\nSign in again:\n  az login --tenant 11111111-2222-4333-8444-555555555555$/);
    assert.ok(!error.message.includes('az account set'), 'without a subscription there is nothing to select');
    return true;
  });
  // With the subscription of the deployment known, the way back that needs no browser comes first: an az login adds an account, it does not remove the earlier one.
  assert.throws(() => ensureTenant(recorded, { environment: 'envx', subscription: 'sub-1', read: read(other) }), (error) => {
    assert.match(error.message, /If "az account list" still shows the subscription sub-1, this selects it again:\n  az account set --subscription sub-1\nOtherwise sign in again:\n  az login --tenant 11111111-2222-4333-8444-555555555555$/);
    return true;
  });
  assert.throws(() => ensureTenant(recorded, { read: read(other) }), /but this deployment belongs to the tenant/);

  reads = 0;
  ensureTenant(undefined, { read: read(other) });
  ensureTenant('', { read: read(other) });
  assert.equal(reads, 0, 'with no recorded tenant az is not even asked');
  assert.doesNotThrow(() => ensureTenant(recorded, { read: () => '' }), 'a tenant that cannot be read is not a different one');
  assert.throws(() => ensureTenant(recorded, { read: () => { throw new Error('az account show failed (exit 1).'); } }), /az account show failed/, 'a sign-in that is gone is reported by az itself');
});

test('a step that failed is explained by a sign-in that moved to another tenant, and only by that', () => {
  const recorded = '11111111-2222-4333-8444-555555555555';
  const other = '99999999-8888-4777-8666-555555555555';
  const failed = Object.assign(new Error('node cli.js up --yes failed (exit 1).\nFabric API error: 404\n   Details: The provided workspace was not found\n   RootActivityId: x\n   Verify the target'), { status: 1 });
  const moved = () => ensureTenant(recorded, { environment: 'envx', subscription: 'sub-1', read: () => other });
  const same = () => ensureTenant(recorded, { environment: 'envx', read: () => recorded });

  // Moved: the cause is what is reported (and it can be told by its code), with the first lines of the failure under it, and the failure itself as its cause.
  assert.throws(() => explainFailure(failed, moved), (error) => {
    assert.equal(error.code, 'TENANT_CHANGED');
    assert.equal(error.cause, failed);
    assert.match(error.message, new RegExp(`^The Azure CLI is signed in to the tenant ${other}, but the environment "envx" belongs to the tenant ${recorded}\\.`));
    assert.match(error.message, /az login --tenant 11111111-2222-4333-8444-555555555555\n\nThe step that stopped had failed with:\n {2}node cli\.js up --yes failed \(exit 1\)\.\n {2}Fabric API error: 404\n {2}Details: The provided workspace was not found$/);
    assert.ok(!error.message.includes('RootActivityId'), 'only the first three lines');
    return true;
  });
  const long = new Error(`failed ${'x'.repeat(500)}`);
  assert.throws(() => explainFailure(long, moved), (error) => error.message.split('\n').every((line) => line.length < 600) && !error.message.includes('x'.repeat(301)), 'a long line is cut');
  assert.throws(() => explainFailure('a plain string', moved), /had failed with:\n {2}a plain string$/, 'whatever was thrown');

  // Not moved: the original error is thrown as it is, with its code and status.
  assert.throws(() => explainFailure(failed, same), (error) => error === failed && error.status === 1);
  // The check cannot tell (az itself is not working): the original error is not replaced by the check's.
  assert.throws(() => explainFailure(failed, () => { throw new Error('az account show failed (exit 1).'); }), (error) => error === failed);
  // An error that already is about the tenant is not looked at again, or wrapped.
  const already = Object.assign(new Error('the tenant changed'), { code: 'TENANT_CHANGED' });
  assert.throws(() => explainFailure(already, () => { throw new Error('must not be asked'); }), (error) => error === already);
});
