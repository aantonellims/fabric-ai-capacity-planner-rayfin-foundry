import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  appConnection, connectorBlock, desiredConnectors, forgetRayfinRecord, keytarProblemIn, planConnectors, rayfinCli, rayfinEnv, readConnectors, receiptItemId, withConnectors, withoutHostingUrls,
} from '../scripts/lib/rayfin.mjs';

const FUAM = { name: 'fuamcore', workspaceId: 'aaaaaaaa-1111-4111-8111-111111111111', itemId: 'bbbbbbbb-2222-4222-8222-222222222222' };
const METRICS = { name: 'capacitymetrics', workspaceId: 'cccccccc-3333-4333-8333-333333333333', itemId: 'dddddddd-4444-4444-8444-444444444444' };

const NEUTRAL = [
  'id: demo',
  'services:',
  '  auth:',
  '    allowedRedirectUris:',
  '      - http://localhost:5173',
  '  data:',
  '    enabled: false',
  'secrets:',
  '  - name: FOUNDRY_PROJECT_ENDPOINT',
  '    description: Address of the project (not a credential)',
  '',
].join('\n');

test('a connector is written as the block the Rayfin CLI reads, and only from real ids and a plain name', () => {
  assert.deepEqual(connectorBlock({ ...FUAM, workspaceId: FUAM.workspaceId.toUpperCase() }), [
    '  - name: fuamcore',
    '    type: fabric-semanticmodel',
    '    config:',
    `      workspaceId: ${FUAM.workspaceId}`,
    `      itemId: ${FUAM.itemId}`,
    '    auth:',
    '      type: delegated',
    '    version: "1"',
    '    operations:',
    '      - name: executeQuery',
  ]);
  assert.throws(() => connectorBlock({ ...FUAM, workspaceId: 'not-a-guid' }), /workspace id.*not a GUID/);
  assert.throws(() => connectorBlock({ ...FUAM, itemId: '' }), /item id.*not a GUID/);
  assert.throws(() => connectorBlock({ ...FUAM, name: 'Bad Name' }), /not a connector name/);
});

test('the connectors of a rayfin.yml are read in both forms the CLI writes them, and other keys are not mistaken for them', () => {
  const yaml = withConnectors(NEUTRAL, [FUAM, METRICS]);
  assert.deepEqual(readConnectors(yaml), [FUAM, METRICS]);
  // `rayfin connector add` puts `type` after the operations, and keeps the quotes of the version.
  const other = ['id: demo', 'connectors:', '  - name: fuamcore', '    config:', `      workspaceId: ${FUAM.workspaceId.toUpperCase()}`, `      itemId: ${FUAM.itemId}`, '    auth:', '      type: delegated', '    operations:', '      - name: executeQuery', '    type: fabric-semanticmodel', 'secrets: []', ''].join('\n');
  assert.deepEqual(readConnectors(other), [FUAM]);
  assert.deepEqual(readConnectors(NEUTRAL), []);
  assert.deepEqual(readConnectors('connectors: []\n'), []);
});

test('writing the connectors changes nothing else in the file, keeps its line endings, and removes the key when there are none', () => {
  const written = withConnectors(NEUTRAL, [FUAM]);
  assert.ok(written.startsWith('id: demo\n'));
  assert.ok(written.indexOf('connectors:') < written.indexOf('secrets:'), 'the block goes before secrets:');
  assert.equal(withConnectors(written, []), NEUTRAL, 'removing the connectors gives back the original text');
  assert.equal(withConnectors(withConnectors(NEUTRAL, [FUAM]), [FUAM]), written, 'writing the same connectors again changes nothing');

  const replaced = withConnectors(withConnectors(NEUTRAL, [FUAM, METRICS]), [METRICS]);
  assert.deepEqual(readConnectors(replaced), [METRICS]);
  assert.doesNotMatch(replaced, /fuamcore/);

  const windows = NEUTRAL.replace(/\n/g, '\r\n');
  const crlf = withConnectors(windows, [FUAM]);
  assert.ok(!/[^\r]\n/.test(crlf), 'every line of a CRLF file ends with CRLF');
  assert.equal(withConnectors(crlf, []), windows);

  assert.equal(withConnectors('id: demo\n', [FUAM]).endsWith('executeQuery\n'), true, 'a file with no secrets key gets the block at the end');
  assert.equal(withConnectors('id: demo', []), 'id: demo', 'a file without a final newline stays without one');
});

test('the connectors of an app are FUAM first, then the Capacity Metrics model, and only what is given', () => {
  assert.deepEqual(desiredConnectors({}), []);
  assert.deepEqual(desiredConnectors({ fuam: { workspaceId: FUAM.workspaceId, modelId: FUAM.itemId } }), [FUAM]);
  assert.deepEqual(desiredConnectors({ capacityMetrics: { workspaceId: METRICS.workspaceId, modelId: METRICS.itemId } }), [METRICS]);
  assert.deepEqual(desiredConnectors({
    capacityMetrics: { workspaceId: METRICS.workspaceId, modelId: METRICS.itemId }, fuam: { workspaceId: FUAM.workspaceId, modelId: FUAM.itemId },
  }), [FUAM, METRICS]);
  assert.deepEqual(desiredConnectors({ fuam: { workspaceId: FUAM.workspaceId } }), [], 'a source without its model id is not declared');
});

test('a connector plan is only made when the file differs, whatever the letter case of the ids', () => {
  const yaml = withConnectors(NEUTRAL, [FUAM, METRICS]);
  assert.equal(planConnectors(yaml, [FUAM, METRICS]), undefined);
  assert.equal(planConnectors(yaml, [{ ...METRICS, itemId: METRICS.itemId.toUpperCase() }, FUAM]), undefined, 'same connectors, other order and letter case');
  assert.deepEqual(readConnectors(planConnectors(yaml, [FUAM])), [FUAM], 'a connector that is no longer wanted is removed');
  assert.deepEqual(readConnectors(planConnectors(NEUTRAL, [FUAM])), [FUAM]);
  assert.equal(planConnectors(NEUTRAL, []), undefined, 'nothing wanted, nothing declared');
  assert.equal(planConnectors(yaml, []).includes('connectors:'), false);
});

test('the hosting URL that Rayfin adds to the file is taken out again, and nothing else is', () => {
  const before = withConnectors(NEUTRAL, [FUAM]);
  const urlAdded = before.replace('      - http://localhost:5173\n', '      - http://localhost:5173\n      - https://example.fabric.microsoft.com/app\n');
  assert.equal(withoutHostingUrls(before, urlAdded), before);
  assert.equal(withoutHostingUrls(before, before), undefined, 'unchanged');
  const edited = urlAdded.replace('enabled: false', 'enabled: true');
  assert.equal(withoutHostingUrls(before, edited), undefined, 'another change is left for the person to see');
  const secretAdded = `${urlAdded}  - name: EXTRA\n`;
  assert.equal(withoutHostingUrls(before, secretAdded), undefined);
});

test('the item of the app is read from the receipt, else from the project record of that workspace', () => {
  const record = { deployments: {
    a: { itemName: 'app', fabricItemId: FUAM.itemId, fabricWorkspaceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', fabricApiUrl: 'https://api.example/a', publishableKey: 'pk_a' },
    b: { itemName: 'app', fabricItemId: METRICS.itemId, fabricWorkspaceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', fabricApiUrl: 'https://api.example/b', publishableKey: 'pk_b' },
  } };
  const read = () => record;
  assert.equal(receiptItemId({ deployment: { fabricItemId: FUAM.workspaceId } }, 'app', read), FUAM.workspaceId);
  assert.equal(receiptItemId({ deployment: { itemId: METRICS.workspaceId } }, 'app', read), METRICS.workspaceId);
  assert.equal(receiptItemId({}, 'app', read, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'), METRICS.itemId, 'the entry of the workspace that was deployed to');
  assert.equal(receiptItemId({}, 'other', read), undefined);
  assert.equal(receiptItemId({}, 'app', () => { throw new Error('no record'); }), undefined, 'the record is optional');

  assert.deepEqual(appConnection({}, { itemName: 'app', workspaceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }, read), { apiUrl: 'https://api.example/a', publishableKey: 'pk_a' });
  assert.deepEqual(appConnection({ deployment: { fabricApiUrl: ' https://api.example/r ', publishableKey: 'pk_r' } }, { itemName: 'app' }, read), { apiUrl: 'https://api.example/r', publishableKey: 'pk_r' });
  assert.deepEqual(appConnection({}, { itemName: 'app' }, () => { throw new Error('no record'); }), { apiUrl: undefined, publishableKey: undefined });
});

test('the record of a deleted app is forgotten, and only that one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cup-record-'));
  try {
    const file = join(dir, '.deployments.json');
    writeFileSync(file, JSON.stringify({ active: 'a', deployments: { a: { fabricItemId: FUAM.itemId }, b: { fabricItemId: METRICS.itemId } } }));
    assert.equal(forgetRayfinRecord('55555555-5555-4555-8555-555555555555', file), false, 'an item that is not in the record');
    assert.equal(forgetRayfinRecord(FUAM.itemId, file), true);
    const kept = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(Object.keys(kept.deployments), ['b']);
    assert.equal(kept.active, 'b', 'the active entry moves to one that is left');
    assert.equal(forgetRayfinRecord(METRICS.itemId, file), true);
    assert.equal(existsSync(file), false, 'the file goes with its last entry');
    assert.equal(forgetRayfinRecord(METRICS.itemId, file), false, 'nothing to forget when there is no file');
    assert.equal(forgetRayfinRecord(undefined, file), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the Rayfin CLI is signed in with the Azure CLI token and tenant, unless the person asks for their own login', () => {
  assert.deepEqual(rayfinEnv({ rayfinLogin: true }, { token: () => { throw new Error('no token needed'); } }), {});
  assert.deepEqual(rayfinEnv({}, { token: () => 'a-token', tenant: 'a-tenant' }), { RAYFIN_TOKEN: 'a-token', RAYFIN_TENANT_ID: 'a-tenant' });
  assert.deepEqual(rayfinEnv({}, { token: () => 'a-token' }), { RAYFIN_TOKEN: 'a-token' });
});

// A project folder whose install is faked: `install` writes the manifest of the CLI the way `npm ci` would, and records what it was asked.
const withProject = (work) => {
  const dir = mkdtempSync(join(tmpdir(), 'cup-cli-'));
  try {
    const calls = [];
    const install = (command, args, options) => {
      calls.push([command, ...args, options.cwd]);
      mkdirSync(join(dir, 'node_modules', '@microsoft', 'rayfin-cli'), { recursive: true });
      writeFileSync(join(dir, 'node_modules', '@microsoft', 'rayfin-cli', 'package.json'), JSON.stringify({ bin: { rayfin: 'dist/index.js' } }));
    };
    return work({ dir, calls, install, quiet: () => {} });
  } finally { rmSync(dir, { recursive: true, force: true }); }
};

test('the dependencies of the app are installed once, without running their install scripts, and the CLI of the project is the one that runs', () => {
  withProject(({ dir, calls, install, quiet }) => {
    const unused = () => { throw new Error('the OS keychain module is only looked at for --rayfin-login'); };
    const cli = rayfinCli({ dir, run: install, say: quiet, keytarProblem: unused });
    assert.equal(cli, join(dir, 'node_modules', '@microsoft', 'rayfin-cli', 'dist/index.js'));
    assert.deepEqual(calls, [['npm', 'ci', '--ignore-scripts', '--no-audit', '--no-fund', dir]], 'the install scripts are the one place where github.com, Python and a C++ compiler could be needed');
    rayfinCli({ dir, run: install, say: quiet, keytarProblem: unused });
    assert.equal(calls.length, 1, 'nothing is installed the second time');
  });
});

test('--rayfin-login installs with the install scripts, even when the npm configuration skips them, and stops with the remedy and Node.js\'s own words when keytar does not load', () => {
  withProject(({ dir, calls, install, quiet }) => {
    const looked = [];
    const loads = (folder) => { looked.push(folder); return undefined; };
    rayfinCli({ dir, run: install, say: quiet, rayfinLogin: true, keytarProblem: loads });
    assert.deepEqual(calls, [['npm', 'ci', '--ignore-scripts=false', '--no-audit', '--no-fund', dir]], 'an `ignore-scripts=true` in an .npmrc would otherwise leave keytar without its binary');
    assert.deepEqual(looked, [dir], 'and keytar is tried in the project');
    rayfinCli({ dir, run: install, say: quiet, rayfinLogin: true, keytarProblem: loads });
    assert.equal(calls.length, 1, 'an install that is there is not made again');
    assert.equal(looked.length, 2, 'but keytar is tried again: that install may have been made without its scripts, by a run without --rayfin-login');
    assert.throws(() => rayfinCli({ dir, run: install, say: quiet, rayfinLogin: true, keytarProblem: () => 'Error: libsecret-1.so.0: cannot open shared object file' }), (error) => {
      assert.match(error.message, /keytar, the native module that the sign-in cache of the Rayfin CLI loads.*does not load, and --rayfin-login/);
      assert.match(error.message, /installed without running install scripts[\s\S]*npm rebuild keytar --ignore-scripts=false/);
      assert.match(error.message, /github\.com[\s\S]*C\+\+ compiler[\s\S]*libsecret library/);
      assert.match(error.message, /leave --rayfin-login out/);
      assert.match(error.message, /What Node\.js said: Error: libsecret-1\.so\.0: cannot open shared object file$/);
      return true;
    });
  });
});

test('an install that fails because of --rayfin-login says that the install scripts are the reason, and one that fails without it does not', () => {
  const failing = () => { throw new Error('npm ci --ignore-scripts=false --no-audit failed (exit 1).\nnpm error gyp ERR! find Python'); };
  withProject(({ dir, quiet }) => {
    assert.throws(() => rayfinCli({ dir, run: failing, say: quiet, rayfinLogin: true }), /gyp ERR! find Python\n--rayfin-login installs the dependencies with their install scripts.*Without --rayfin-login the install runs no install script/s);
    assert.throws(() => rayfinCli({ dir, run: failing, say: quiet }), (error) => !/--rayfin-login/.test(error.message) && /gyp ERR!/.test(error.message));
  });
});

test('keytar is tried by loading it in the project: a module that loads is fine, and one that throws is explained by the line that Node.js printed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cup-keytar-'));
  try {
    assert.match(String(keytarProblemIn(dir)), /^Error: Cannot find module 'keytar'/, 'a project without it');
    const stub = join(dir, 'node_modules', 'keytar');
    mkdirSync(stub, { recursive: true });
    writeFileSync(join(stub, 'package.json'), JSON.stringify({ name: 'keytar', main: 'index.js' }));
    writeFileSync(join(stub, 'index.js'), 'module.exports = {};\n');
    assert.equal(keytarProblemIn(dir), undefined, 'a module that loads');
    writeFileSync(join(stub, 'index.js'), "throw new Error('libsecret-1.so.0: cannot open shared object file');\n");
    assert.equal(keytarProblemIn(dir), 'Error: libsecret-1.so.0: cannot open shared object file');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the deployment hands the choice of the sign-in to the installation of the Rayfin CLI', () => {
  assert.ok(/rayfinCli\(\{ rayfinLogin: options\.rayfinLogin \}\)/.test(readFileSync(new URL('../scripts/deploy.mjs', import.meta.url), 'utf8')), 'deploy.mjs gives rayfinCli the --rayfin-login choice');
});
