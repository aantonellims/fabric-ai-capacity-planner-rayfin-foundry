import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Refusal, tokenExpiryMs } from '../scripts/lib/measure-run.mjs';
import { validateMeasurement as validate } from '../scripts/lib/measure-result.mjs';
import { POWERBI_RESOURCE } from '../scripts/lib/measure-route.mjs';
import { main, tokens, validateMeasurement } from '../scripts/measure-data-agent.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const script = join(root, 'scripts', 'measure-data-agent.mjs');
const run = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: 'utf8', timeout: 30_000 });

test('--help describes the options and exits 0; an option that does not exist is refused with a pointer to it', () => {
  const help = run('--help');
  assert.equal(help.status, 0);
  assert.match(help.stdout, /^Usage: node scripts\/measure-data-agent\.mjs/);
  assert.match(help.stdout, /--allow-all-models/);
  const unknown = run('--token', 'x');
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /Unknown option: --token/);
  assert.match(unknown.stderr, /--help/);
  assert.equal(unknown.stdout, '');
});

test('a command that is not complete says what is missing before it asks anything of the Azure CLI or of the cloud', () => {
  const none = run();
  assert.equal(none.status, 1);
  for (const option of ['--workspace', '--agent', '--questions', '--events-uri', '--output']) assert.ok(none.stderr.includes(`${option} is needed`), option);
  assert.match(none.stderr, /Say which models the agent may read/);
  assert.doesNotMatch(none.stderr, /Azure CLI|az login/, 'no sign-in was asked for');
  assert.match(none.stderr, /Nothing was sent/);
});

test('the validator that the app’s loader mirrors is exported by the tool itself', () => {
  assert.equal(validateMeasurement, validate);
  assert.equal(typeof main, 'function');
});

test('tokens come from the Azure CLI when they are needed, are kept for 25 minutes, and give the object id of the person from the Power BI one', async () => {
  const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const jwt = [part({ alg: 'none' }), part({ oid: 'EEEEEEEE-EEEE-4EEE-8EEE-EEEEEEEEEEEE' }), 'x'.repeat(12)].join('.');
  const asked = [];
  let clock = 1_000_000;
  const { token, state } = tokens({ read: (resource) => { asked.push(resource); return resource === POWERBI_RESOURCE ? jwt : `token-for-${resource}`; }, now: () => clock });
  assert.equal(state.oid, undefined);
  assert.equal(await token('https://api.fabric.microsoft.com'), 'token-for-https://api.fabric.microsoft.com');
  assert.equal(await token('https://api.fabric.microsoft.com'), 'token-for-https://api.fabric.microsoft.com');
  assert.equal(await token(POWERBI_RESOURCE), jwt);
  assert.equal(state.oid, 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee');
  assert.equal(asked.length, 2, 'the second request for the same resource was answered from memory');
  clock += 26 * 60_000;
  await token('https://api.fabric.microsoft.com');
  assert.equal(asked.length, 3, 'after 25 minutes it is asked for again');
});

test('when the Azure CLI gives no token the person is told to sign in, with its own words and without any secret', async () => {
  const { token } = tokens({ read: () => { throw Object.assign(new Error('az failed'), { detail: 'ERROR: Please run "az login" to setup account. Bearer abcdefghijklmnopqrstuvwx' }); } });
  await assert.rejects(token('https://api.fabric.microsoft.com'), (error) => error instanceof Refusal && /gave no access token for https:\/\/api\.fabric\.microsoft\.com.*az login/.test(error.message) && !/abcdefghijklmnop/.test(error.message));
  const empty = tokens({ read: () => '' });
  await assert.rejects(empty.token('r'), /gave an empty access token/);
});

test('a token is asked for again before it expires: when it has less than 10 minutes left, whatever its age, and the 25 minutes still apply to one that says nothing of its end', async () => {
  const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  let clock = Date.parse('2026-12-08T10:00:00.000Z');
  const mint = (minutesLeft) => [part({ alg: 'none' }), part({ exp: Math.floor((clock + minutesLeft * 60_000) / 1000) }), 'x'.repeat(12)].join('.');
  const asked = [];
  const { token } = tokens({ read: (resource) => { asked.push(resource); return mint(12); }, now: () => clock });
  await token('https://resource.example.microsoft.com');
  await token('https://resource.example.microsoft.com');
  assert.equal(asked.length, 1);
  clock += 3 * 60_000;
  assert.equal(asked.length, 1);
  await token('https://resource.example.microsoft.com');
  assert.equal(asked.length, 2, 'it had 9 minutes left, so it was asked for again');
  assert.equal(tokenExpiryMs(mint(30)), clock + 30 * 60_000);
  assert.equal(tokenExpiryMs('not a token'), undefined);
  assert.equal(tokenExpiryMs([part({}), part({ exp: 'soon' }), 'x'].join('.')), undefined);
});

test('the tool starts no process of its own and builds no command: the only call to another program is the repository’s helper for the Azure CLI’s tokens, with fixed arguments', () => {
  const files = [join(root, 'scripts', 'measure-data-agent.mjs'), ...readdirSync(join(root, 'scripts', 'lib')).filter((name) => name.startsWith('measure-')).map((name) => join(root, 'scripts', 'lib', name))];
  assert.ok(files.length >= 8, `${files.length} files`);
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    assert.doesNotMatch(source, /child_process|\bexecSync\b|\bspawn(Sync)?\b|\beval\(|new Function\(/, file);
    assert.doesNotMatch(source, /\b(?:ghp|gho|ghs)_[A-Za-z0-9]{20,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, `${file} holds something that looks like a token`);
  }
});
