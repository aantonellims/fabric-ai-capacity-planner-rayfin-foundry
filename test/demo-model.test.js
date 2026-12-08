import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { definitionParts, main, parseDeployArgs, rlsNotes } from '../demo-model/deploy.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (file) => readFileSync(join(root, file), 'utf8').replace(/\r\n/g, '\n');
const decode = (part) => Buffer.from(part.payload, 'base64').toString('utf8');
const byPath = (parts) => new Map(parts.map((part) => [part.path, part]));
const WORKSPACE = 'aaaaaaaa-1111-4111-8111-111111111111';
const ROLE_PART = 'definition/roles/Single region.tmdl';
const ROLE_FILE = 'demo-model/optional/roles/Single region.tmdl';

test('the default definition is the model as it is on disk, with no role and no ref role', () => {
  const parts = definitionParts();
  const onDisk = ['definition.pbism', ...readdirSync(join(root, 'demo-model', 'definition'), { recursive: true }).filter((name) => name.endsWith('.tmdl')).map((name) => `definition/${name.split('\\').join('/')}`)];
  assert.deepEqual(parts.map((part) => part.path).sort(), onDisk.sort());
  for (const part of parts) assert.equal(decode(part), read(`demo-model/${part.path}`), part.path);
  assert.ok(!parts.some((part) => part.path.startsWith('definition/roles/')), 'no role part');
  assert.doesNotMatch(decode(byPath(parts).get('definition/model.tmdl')), /^ref role /m);
  assert.deepEqual(definitionParts({}), parts);
  assert.deepEqual(definitionParts({ withRls: false }), parts);
});

test('--with-rls adds the role part and one ref role line to model.tmdl, and changes nothing else', () => {
  const plain = byPath(definitionParts());
  const withRole = byPath(definitionParts({ withRls: true }));
  assert.deepEqual([...withRole.keys()].filter((path) => !plain.has(path)), [ROLE_PART]);
  assert.deepEqual([...plain.keys()].filter((path) => !withRole.has(path)), []);
  assert.deepEqual([...plain.keys()].filter((path) => plain.get(path).payload !== withRole.get(path).payload), ['definition/model.tmdl']);
  assert.equal(decode(withRole.get('definition/model.tmdl')), `${decode(plain.get('definition/model.tmdl')).replace(/\n*$/, '\n')}\nref role 'Single region'\n`);
  assert.equal(decode(withRole.get(ROLE_PART)), read(ROLE_FILE), 'the role part is the file');
  assert.match(read(ROLE_FILE), /^role 'Single region'$/m, 'the ref names the role that the file declares');
});

test('the role filters a column that exists in a table of the model, to a value that table holds, and that table filters the sales', () => {
  const role = read(ROLE_FILE);
  assert.match(role, /^\tmodelPermission: read$/m);
  const permissions = [...role.matchAll(/^\ttablePermission ('[^']+'|[^\s=]+) = (.+)$/gm)];
  assert.equal(permissions.length, 1, 'one table is filtered');
  const table = permissions[0][1].replace(/^'|'$/g, '');
  const filter = /^(?:'([^']+)'|(\w+))\[([^\]]+)\] = "([^"]+)"$/.exec(permissions[0][2]);
  assert.ok(filter, `the filter is one comparison of a column with a value: ${permissions[0][2]}`);
  const [, quoted, bare, column, value] = filter;
  assert.equal(quoted ?? bare, table, 'the column is read from the table that is filtered');

  const columns = [...read(`demo-model/definition/tables/${table}.tmdl`).matchAll(/^\tcolumn ('[^']+'|\S+)$/gm)].map(([, name]) => name.replace(/^'|'$/g, ''));
  assert.ok(columns.includes(column), `${table} has no column ${column}: ${columns.join(', ')}`);

  // Store[Region] is read from the sites of the generator: the role must keep some stores and leave some out.
  assert.equal(`${table}[${column}]`, 'Store[Region]');
  const sites = read('demo-model/definition/expressions.tmdl').split(/^expression /m).find((block) => block.startsWith('StoreBase'));
  const stores = [...sites.matchAll(/^\t+\{"[^"]+", "[^"]+", "([^"]+)", (\d+)\},?$/gm)].map(([, region, count]) => ({ region, count: Number(count) }));
  const total = stores.reduce((sum, site) => sum + site.count, 0);
  const kept = stores.filter((site) => site.region === value).reduce((sum, site) => sum + site.count, 0);
  assert.ok(kept > 0 && kept < total, `the role keeps ${kept} of ${total} stores`);
  assert.ok(read('demo-model/README.md').includes(`of the ${total} stores it keeps the ${kept} of ${value}`), 'the README says how many stores the role keeps');

  assert.match(read('demo-model/definition/relationships.tmdl'), new RegExp(`fromColumn: Sales\\.\\w+\\n\\ttoColumn: ${table}\\.\\w+`), `${table} filters Sales through a relationship`);
});

test('--with-rls goes with --workspace and --no-refresh, and is refused with --delete, --refresh-only, or anything the script does not know', () => {
  const args = (...more) => ['--workspace', WORKSPACE, ...more];
  const expected = (changes = {}) => ({ workspace: WORKSPACE, delete: false, refreshOnly: false, noRefresh: false, withRls: false, ...changes });
  assert.deepEqual(parseDeployArgs(args()), expected());
  assert.deepEqual(parseDeployArgs(args('--no-refresh')), expected({ noRefresh: true }));
  assert.deepEqual(parseDeployArgs(args('--refresh-only')), expected({ refreshOnly: true }));
  assert.deepEqual(parseDeployArgs(args('--delete')), expected({ delete: true }));
  assert.deepEqual(parseDeployArgs(['--with-rls', '--no-refresh', '--workspace', WORKSPACE]), expected({ withRls: true, noRefresh: true }));
  assert.equal(parseDeployArgs([]).workspace, undefined, 'a missing workspace is for workspaceFrom to say');

  assert.throws(() => parseDeployArgs(args('--with-rls', '--delete')), /--with-rls.*--delete/);
  assert.throws(() => parseDeployArgs(args('--with-rls', '--refresh-only')), /--with-rls.*--refresh-only/);
  assert.throws(() => parseDeployArgs([...args('--with-rls'), '--workspace', WORKSPACE]), /--workspace can be given once/);
  assert.throws(() => parseDeployArgs(args('--with-rsl')), /Unknown option: --with-rsl/);
  // A mistyped dash, a word with no dashes and a stray value are refused too: each would otherwise leave the role out of the definition without a word.
  for (const typo of ['-with-rls', '\u2014with-rls', '\u2013with-rls', 'with-rls', 'extra', '-no-refresh', '']) assert.throws(() => parseDeployArgs(args('--with-rls', typo)), /Unexpected argument/, JSON.stringify(typo));
  assert.throws(() => parseDeployArgs([WORKSPACE, '--with-rls']), /Unexpected argument/);
});

test('--rls-member is refused as an option the script does not know, with the usage: a member sent in the definition was not kept, so the members are added on the Security page', () => {
  for (const argv of [
    ['--workspace', WORKSPACE, '--with-rls', '--rls-member', 'user@contoso.com'],
    ['--workspace', WORKSPACE, '--rls-member', 'user@contoso.com'],
    ['--workspace', WORKSPACE, '--with-rls', '--rls-member=user@contoso.com'],
    ['--workspace', WORKSPACE, '--with-rls', '--rls-member'],
  ]) {
    assert.throws(() => parseDeployArgs(argv), (error) => {
      const [first, usage, ...more] = error.message.split('\n');
      assert.match(first, /^Unknown option: --rls-member/);
      assert.match(usage, /^Usage: node demo-model\/deploy\.mjs --workspace <id> \[--no-refresh\] \[--with-rls\]/);
      assert.doesNotMatch(usage, /rls-member/, 'the usage does not offer the option');
      assert.deepEqual(more, []);
      return true;
    }, JSON.stringify(argv));
  }
});

test('the parts are sorted by path, hold LF text whatever the line endings on disk, and come out the same every time', () => {
  const crlf = (file, encoding) => readFileSync(file, encoding).replace(/\r?\n/g, '\r\n');
  for (const options of [{}, { withRls: true }]) {
    const parts = definitionParts(options);
    const paths = parts.map((part) => part.path);
    assert.deepEqual(paths, [...paths].sort((a, b) => a.localeCompare(b)));
    assert.equal(new Set(paths).size, paths.length, 'no path twice');
    for (const part of parts) {
      assert.equal(part.payloadType, 'InlineBase64');
      assert.doesNotMatch(decode(part), /\r|^\uFEFF/, part.path);
    }
    assert.deepEqual(definitionParts(options), parts);
    assert.deepEqual(definitionParts({ ...options, readFile: crlf }), parts, 'CRLF files give the same parts');
  }
});

test('a deployment with no --with-rls says nothing more than it did, and one with it says that the members are added on the Security page, and what later runs do to them', () => {
  assert.deepEqual(rlsNotes({}), []);
  const notes = rlsNotes({ withRls: true }).join('\n');
  assert.match(notes, /Single region/);
  assert.match(notes, /Viewer/);
  assert.match(notes, /no members until you add them on the model's Security page/);
  assert.match(notes, /A deployment with --with-rls keeps the members you added there/);
  assert.match(notes, /a deployment without it removes the role and its members/);
  assert.doesNotMatch(notes, /rls-member/);
});

const MODEL_ID = 'bbbbbbbb-2222-4222-8222-222222222222';
const reply = (status, body = {}, headers = {}) => ({ status, ok: status < 400, headers: { get: (name) => headers[name.toLowerCase()] ?? null }, json: async () => body, text: async () => JSON.stringify(body) });
const summary = (call) => (call.api === 'findModel' ? `findModel ${call.workspaceId}` : `${call.api} ${call.method} ${call.path}`);

// main with fakes for everything that leaves the machine: what it called, and what it printed.
async function runMain(t, argv, { model } = {}) {
  const calls = [];
  const printed = [];
  const unexpected = (api, method, path) => { throw new Error(`unexpected ${api} call: ${method} ${path}`); };
  const deps = {
    sleep: async () => {},
    findModel: async (workspaceId) => { calls.push({ api: 'findModel', workspaceId }); return model; },
    fabric: async (method, path, body) => {
      calls.push({ api: 'fabric', method, path, body });
      if (method === 'POST' && path === `/workspaces/${WORKSPACE}/semanticModels`) return reply(201, { id: MODEL_ID });
      if (method === 'POST' && path === `/workspaces/${WORKSPACE}/semanticModels/${MODEL_ID}/updateDefinition`) return reply(200);
      if (method === 'DELETE' && path === `/workspaces/${WORKSPACE}/semanticModels/${MODEL_ID}`) return reply(200);
      return unexpected('fabric', method, path);
    },
    powerbi: async (method, path, body) => {
      calls.push({ api: 'powerbi', method, path, body });
      const base = `/groups/${WORKSPACE}/datasets/${MODEL_ID}/refreshes`;
      if (method === 'POST' && path === base) return reply(202, {}, { 'x-ms-request-id': 'refresh-1' });
      if (method === 'GET' && path === `${base}/refresh-1`) return reply(200, { status: 'Completed' });
      if (method === 'GET' && path === `${base}?$top=1`) return reply(200, { value: [{ status: 'Completed', startTime: '2026-01-01T00:00:00Z', endTime: '2026-01-01T00:00:30Z' }] });
      return unexpected('powerbi', method, path);
    },
  };
  const log = t.mock.method(console, 'log', (...words) => printed.push(words.join(' ')));
  try {
    await main(argv, deps);
  } finally {
    log.mock.restore();
  }
  return { calls, printed };
}
const sentTo = (calls, path) => calls.find((call) => call.api === 'fabric' && call.path.endsWith(path))?.body.definition;

test('what is sent to Fabric follows the options, for a model that is created and for one that is updated: the role only with --with-rls, and a run without it sends none', async (t) => {
  const created = await runMain(t, ['--workspace', WORKSPACE, '--no-refresh']);
  assert.deepEqual(sentTo(created.calls, '/semanticModels'), { format: 'TMDL', parts: definitionParts() });
  assert.ok(!created.printed.some((line) => /Row-level security/.test(line)), 'a default deployment prints no note about roles');
  assert.ok(!created.calls.some((call) => call.api === 'powerbi'), '--no-refresh starts no refresh');

  const model = { id: MODEL_ID };
  const withRole = await runMain(t, ['--workspace', WORKSPACE, '--with-rls', '--no-refresh'], { model });
  assert.deepEqual(sentTo(withRole.calls, '/updateDefinition'), { format: 'TMDL', parts: definitionParts({ withRls: true }) });
  for (const line of rlsNotes({ withRls: true })) assert.ok(withRole.printed.includes(line), line);
  assert.ok(withRole.printed.includes(`Model id: ${MODEL_ID}`));

  const again = await runMain(t, ['--workspace', WORKSPACE, '--no-refresh'], { model });
  const parts = sentTo(again.calls, '/updateDefinition').parts;
  assert.deepEqual(parts, definitionParts());
  assert.ok(!parts.some((part) => part.path.startsWith('definition/roles/')), 'the role is taken out again');
});

test('--refresh-only and --delete use the workspace that was named, in every call, and --refresh-only changes no definition', async (t) => {
  const model = { id: MODEL_ID };
  const refreshed = await runMain(t, ['--workspace', WORKSPACE, '--refresh-only'], { model });
  assert.deepEqual(refreshed.calls.filter((call) => call.api === 'fabric'), [], 'no definition is sent');
  assert.deepEqual(refreshed.calls.filter((call) => call.api === 'powerbi').map(summary), [
    `powerbi POST /groups/${WORKSPACE}/datasets/${MODEL_ID}/refreshes`, `powerbi GET /groups/${WORKSPACE}/datasets/${MODEL_ID}/refreshes/refresh-1`, `powerbi GET /groups/${WORKSPACE}/datasets/${MODEL_ID}/refreshes?$top=1`,
  ]);
  assert.deepEqual(refreshed.calls.find((call) => call.api === 'powerbi').body, { type: 'Full', commitMode: 'transactional' });
  assert.ok(refreshed.printed.some((line) => /^Refresh Completed: 30 s/.test(line)));
  await assert.rejects(() => runMain(t, ['--workspace', WORKSPACE, '--refresh-only']), /No semantic model named .* to refresh/);

  const deleted = await runMain(t, ['--workspace', WORKSPACE, '--delete'], { model });
  assert.deepEqual(deleted.calls.map(summary), [`findModel ${WORKSPACE}`, `fabric DELETE /workspaces/${WORKSPACE}/semanticModels/${MODEL_ID}`]);
  assert.ok((await runMain(t, ['--workspace', WORKSPACE, '--delete'])).printed.some((line) => /nothing to delete/.test(line)));
});

test('importing deploy.mjs does nothing, and a combination that is refused stops the script before any call to Azure or Fabric', () => {
  const file = join(root, 'demo-model', 'deploy.mjs');
  // With no PATH the script cannot start az, so even a guard that failed would reach no tenant.
  const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
  const run = (args) => spawnSync(process.execPath, args, { encoding: 'utf8', cwd: tmpdir(), timeout: 60_000, env: { ...process.env, [pathKey]: '' } });
  const imported = run(['--input-type=module', '-e', `await import(${JSON.stringify(pathToFileURL(file).href)}); console.log('imported');`]);
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(imported.stdout.trim(), 'imported');
  assert.equal(imported.stderr, '');

  const refused = run([file, '--workspace', WORKSPACE, '--with-rls', '--delete']);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /--with-rls.*--delete/);
  assert.equal(refused.stdout, '');
  const stray = run([file, '--workspace', WORKSPACE, '--with-rsl']);
  assert.equal(stray.status, 1);
  assert.match(stray.stderr, /Unknown option: --with-rsl/);
  const member = run([file, '--workspace', WORKSPACE, '--with-rls', '--rls-member', 'user@contoso.com']);
  assert.equal(member.status, 1);
  assert.match(member.stderr, /^Unknown option: --rls-member\nUsage: node demo-model\/deploy\.mjs /);
  assert.equal(member.stdout, '');
});

test('the README of the demo model names the Node.js lines that the repository supports, shows only commands that the script accepts, and says what was measured about the members', () => {
  const readme = read('demo-model/README.md');
  assert.doesNotMatch(readme, /Node 18/);
  const needs = /^Needs Node\.js[^\n]*/m.exec(readme)?.[0];
  assert.ok(needs, 'the README says which Node.js it needs');
  const clauses = [...JSON.parse(read('package.json')).engines.node.matchAll(/>=(\d+)\.(\d+)\.\d+ </g)];
  assert.equal(clauses.length, 3);
  for (const [, major, minor] of clauses) assert.match(needs, new RegExp(`\\b${Number(minor) > 0 ? `${major}\\.${minor}` : major}\\b`), `the README says nothing of Node.js ${major}`);

  // Every mention of the command, in a code block or in a sentence, up to the end of the line or the closing backtick.
  const commands = [...readme.matchAll(/node demo-model\/deploy\.mjs ([^\n`]*)/g)].map(([, args]) => args.replace(/\s+#.*$/, '').trim());
  assert.ok(commands.length >= 5, `only ${commands.length} commands were checked`);
  for (const command of commands) {
    const argv = command.split(/\s+/).map((word) => (word === '<id>' ? WORKSPACE : word));
    assert.doesNotThrow(() => parseDeployArgs(argv), command);
  }
  assert.doesNotMatch(readme, /rls-member/, 'the README does not offer an option that the script refuses');
  for (const fact of [
    'The deployment does not add members', 'by hand on the **Security page**', '**What a later deployment does.**', 'keeps the members that were added', 'removes the role and its members',
    '`impersonatedUserName`', 'The caller needs Build permission on the model', '`RLSNotAuthorizedForModel`',
  ]) assert.ok(readme.includes(fact), `the README does not say: ${fact}`);
});
