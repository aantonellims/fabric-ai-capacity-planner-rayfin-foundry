import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NEEDED_RIGHTS } from '../scripts/lib/azure-rights.mjs';
import { NOT_LOOKED_AT, NOT_NEEDED, TENANT_SETTINGS } from '../scripts/lib/tenant-settings.mjs';
import { SOURCE } from '../scripts/build-deploy-notebook.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (file) => readFileSync(join(root, file), 'utf8').replace(/\r\n/g, '\n');
const guide = read('docs/deployment.md');

// The part of the guide under a heading, up to the next heading of the same or a higher level.
const section = (heading) => {
  const start = guide.indexOf(`\n${heading}\n`);
  assert.ok(start >= 0, `the guide has "${heading}"`);
  const level = /^#+/.exec(heading)[0].length;
  const rest = guide.slice(start + heading.length + 2);
  const end = rest.search(new RegExp(`^#{1,${level}} `, 'm'));
  return end < 0 ? rest : rest.slice(0, end);
};

test('the tables of Permissions name the lines of the preflight that exist, by their label and their id, and the Azure rights that the check asks for', () => {
  const permissions = section('### Permissions');
  const code = ['scripts/preflight.mjs', 'scripts/smoke.mjs', 'scripts/lib/azure-rights.mjs', 'scripts/lib/tenant-settings.mjs', 'scripts/lib/fuam-freshness.mjs', 'scripts/lib/allowed-models-check.mjs'].map(read).join('\n');
  const lines = [...permissions.matchAll(/`([A-Z][A-Za-z -]+)` \(`([a-z][a-z-]*(?:-N)?)`\)/g)].map((match) => ({ label: match[1], id: match[2] }));
  assert.ok(lines.length >= 12, `only ${lines.length} lines (label and id) in the tables`);
  for (const { label, id } of lines) {
    // The id as the code gives it (a numbered one by its stem), and the label as the line shows it.
    const idInCode = id.endsWith('-N') ? code.includes(`'${id.slice(0, -1)}`) || code.includes(`\`${id.slice(0, -1)}\${`) : code.includes(`'${id}'`);
    assert.ok(idInCode, `the check id ${id} of the guide is in the code`);
    assert.ok(code.includes(`'${label}'`) || code.includes(`const LABEL = '${label}'`), `the label ${label} of the guide is the one of the line ${id}`);
  }
  for (const id of ['azure-rights', 'login', 'subscription', 'entra', 'azd', 'fabric', 'tenant-settings', 'rayfin', 'fuam', 'fuam-data-N', 'allowed-model-N', 'entra-apps']) assert.ok(lines.some((line) => line.id === id), `the guide names the line ${id}`);
  for (const { action } of NEEDED_RIGHTS) assert.ok(permissions.includes(`\`${action}\``), `the guide lists the Azure right ${action}`);
  assert.deepEqual([...permissions.matchAll(/`(Microsoft\.[A-Za-z]+\/[A-Za-z/]+\/write)`/g)].map((match) => match[1]).filter((action) => !NEEDED_RIGHTS.some((right) => right.action === action)), [], 'and no right that the check does not ask for');
  assert.match(permissions, /A role on one resource group alone is \*\*not\*\* enough: the template is deployed at the subscription level/);
  assert.match(permissions, /It does not see deny assignments, Azure Policy, resource locks or the conditions of a role assignment/);
  assert.match(permissions, /A custom role also needs the other operations of `Microsoft\.Resources\/deployments`[^|]*a custom role has not been tried here/);
  assert.match(permissions, /names every right that it can test, all at once, before anything is created; the tables say which rights it cannot test/);
});

test('the minimum rights for FUAM are a Viewer role on its workspace and Build on its core model, with the 404 that a missing Build gives and what the line is when it is missing', () => {
  const permissions = section('### Permissions');
  assert.match(permissions, /\*\*Viewer\*\* \(or a higher role\) on the FUAM workspace\. Without a role in it the workspace is not found: `No workspace called "…" is available to this account`/);
  assert.match(permissions, /The \*\*Build\*\* permission on `FUAM_Core_SM`, to read its data[^|]*HTTP 404, the same answer as for a model it does not find[^|]*\*Read\* gave 404, \*Build\* gave 200/);
  assert.match(permissions, /`FUAM data` \(`fuam-data-N`\) is a \*\*warning\*\* that names Build; the deployment itself goes on/);
  assert.match(read('README.md'), /needs the \*\*Viewer\*\* role on its workspace and \*\*Build\*\* on that model/);
});

test('the table of the tenant settings holds the settings of the check, by title and name, the one that is not needed, and the one that is not looked at; and the messages point at headings that exist', () => {
  const table = section('### Tenant settings the deployment and the app need');
  for (const { name, title } of TENANT_SETTINGS) {
    assert.ok(new RegExp(`^\\| ${title.replace(/[()]/g, '\\$&')}[^|]* \\| \`${name}\` \\|`, 'm').test(table), `${name} is in the table under its title`);
  }
  for (const { name, title } of NOT_NEEDED) {
    assert.ok(new RegExp(`^\\| ${title.replace(/[()]/g, '\\$&')} \\| \`${name}\` \\| \\*\\*Not needed\\.\\*\\*`, 'm').test(table), `${name} is in the table as not needed`);
    assert.match(table, /call the Fabric IQ MCP server, which Microsoft Learn says this setting does not control/);
  }
  assert.ok(new RegExp(`^\\| ${NOT_LOOKED_AT.title.replace(/[()]/g, '\\$&')}[^|]* \\| Not read: the name in the admin API was not looked up \\|`, 'm').test(table), 'the setting that is not looked at says so');
  assert.match(table, /\| \*\*Not looked at\*\*: the line says so when it reads the settings and finds nothing wrong, and when it cannot read them/);
  const names = [...table.matchAll(/^\| [^|]+ \| `([A-Za-z]+)` \|/gm)].map((match) => match[1]);
  assert.deepEqual(names.filter((name) => ![...TENANT_SETTINGS, ...NOT_NEEDED].some((entry) => entry.name === name)), [], 'a setting in the table that the check does not know');
  assert.match(table, /Only a Fabric administrator can list the tenant settings \(a user's token also needs the scope `Tenant\.Read\.All`\)/);
  assert.match(table, /Other rights that the deployment needs are rights on an item \(the capacity, a workspace, a model\)/);
  const code = read('scripts/lib/tenant-settings.mjs');
  for (const [, anchor] of code.matchAll(/'docs\/deployment\.md#([a-z0-9-]+)'/g)) {
    assert.ok(guide.split('\n').some((line) => /^#{1,6} /.test(line) && line.replace(/^#+\s+/, '').toLowerCase().replace(/[^a-z0-9\s-]/g, '').trim().replace(/\s/g, '-') === anchor), `the heading ${anchor} that the check points at is in the guide`);
  }
});

test('the section on the two switches of the static-hosted apps says what each does, that the policy cannot be changed and takes up to an hour, and that the direct address does not open', () => {
  const text = section('### Strict content security policy and authorized embedding');
  assert.match(text, /\*\*cannot be customised\*\*/);
  assert.match(text, /allows Fabric and Power BI addresses and the app's own backend/);
  assert.match(text, /blocks requests to other addresses, content from other sources and WebAssembly/);
  assert.match(text, /can take up to an hour to apply/);
  assert.doesNotMatch(text, /not from the address that the deployment printed/, 'the link that the deployment prints is the one inside Fabric');
  assert.match(text, /From the title of the setting, and not tested here: when on, the app's own hosting address stops opening, and people have to open the app inside Fabric, from its item in the workspace, which is the link that the deployment prints at its end/);
  assert.equal(TENANT_SETTINGS.find((entry) => entry.name === 'EnforceStrictCspForStaticHostedFabricApps').effect.includes('takes up to an hour to apply'), true, 'the message of the check says the same');
});

test('the section on device codes gives the three ways out, says what the notebook cell supports and does not, and is true of that cell', () => {
  const text = section('### When device-code sign-in is blocked');
  assert.match(text, /\*\*From a terminal on a computer where a browser can be opened\*\*, `az login` signs in with that browser/);
  assert.match(text, /\*\*From Azure Cloud Shell \(Bash\)\*\*, which is already signed in with your account/);
  assert.match(text, /\*\*Tested\*\* on 8 December 2026 \(Cloud Shell in Bash, an ephemeral session/);
  assert.match(text, /The Capacity Events accelerator cannot be connected from Cloud Shell\*\*: its Azure CLI is signed in through a token service that does not issue tokens for the KQL databases/);
  assert.match(text, /An ephemeral session loses its files when it ends/);
  assert.match(text, /`sp_client_id_secret`, `sp_client_secret_secret` and `tenant_id`/);
  assert.match(text, /It supports a client secret only: not a certificate, not a federated credential\. \*\*This notebook path was not tested\*\*: /);
  assert.match(text, /two tenant settings for service principals/);
  const cells = readFileSync(SOURCE, 'utf8').replace(/\r\n/g, '\n');
  const cell = cells.slice(cells.indexOf('def sign_in_service_principal'), cells.indexOf('def expired_code_message'));
  assert.match(cell, /run\(\["az", "login", "--service-principal", "--username", client_id, "--password", client_secret, "--tenant", p\["tenant_id"\], "--output", "none"\],\s*"az login \(service principal\)", show=False\)/, 'the command, which holds the secret, is not shown');
  assert.doesNotMatch(cell, /--certificate|--federated-token|--use-device-code/);
  assert.match(cells, /if p\["sp_client_id_secret"\] and not p\["tenant_id"\]:\n {8}problems\.append\("signing in with a service principal needs tenant_id"\)/);
});

// The two sentences that the lead completes after a live and a local test are marked. Until then they are true either way; the marker is what a release is not cut with.
const MARKERS = ['<!-- R7-SP: lead fills in after the live test -->', '<!-- R7-CSP: lead fills in after the local test -->'];
const DOCS = ['README.md', 'docs/deployment.md', 'docs/deploy-from-notebook.md', 'docs/usage.md', 'docs/architecture.md', 'docs/development.md', 'docs/measuring-data-agents.md'];

test('each marked sentence of the guide is marked once, with the words that were agreed, in the section it belongs to', () => {
  for (const marker of MARKERS) assert.ok(guide.split(marker).length <= 2, `${marker} appears at most once`);
  const markers = DOCS.flatMap((doc) => [...read(doc).matchAll(/<!-- (R7-[A-Z]+:[^>]*)-->/g)].map((match) => `${doc}: <!-- ${match[1]}-->`));
  assert.deepEqual(markers.filter((entry) => !MARKERS.some((marker) => entry.endsWith(marker))), [], 'a marker with other words');
  if (guide.includes(MARKERS[0])) assert.match(section('### When device-code sign-in is blocked'), /<!-- R7-SP: lead fills in after the live test --> Whether the Rayfin CLI accepts the token of a service principal for `rayfin up` and for the secrets has not been tested\./);
  if (guide.includes(MARKERS[1])) assert.match(section('### Strict content security policy and authorized embedding'), /<!-- R7-CSP: lead fills in after the local test --> What the app does under that policy has not been tested\./);
});

// Before a release is cut: CUP_RELEASE=1 npm run test:deploy
test('no guide holds a sentence that is still waiting for a live or a local test when a release is cut', { skip: ['1', 'true'].includes(process.env.CUP_RELEASE ?? '') ? false : 'set CUP_RELEASE=1 to check a release' }, () => {
  const left = DOCS.filter((doc) => /<!-- R7-/.test(read(doc)));
  assert.deepEqual(left, [], 'complete the sentence, then delete its R7 marker');
});
