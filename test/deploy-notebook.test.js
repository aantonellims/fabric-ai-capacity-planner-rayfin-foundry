import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { delimiter, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { buildInfoLine, readBuildInfo } from '../scripts/lib/build-info.mjs';
import { DEFAULT_MODEL, MODELS } from '../scripts/lib/model.mjs';
import { NODE_FLOORS } from '../scripts/preflight.mjs';
import { OUTPUT, SOURCE, buildNotebook, notebookText, parseCells } from '../scripts/build-deploy-notebook.mjs';
import { STEP_ONE_OPTIONS, STEP_TWO_OPTIONS, PAUSED_CAPACITY, parseArgs, optionProblems } from '../scripts/deploy.mjs';
import { parseAgentArgs } from '../scripts/deploy-agents.mjs';
import { parseTeardownArgs } from '../scripts/teardown.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (file) => readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
const notebook = JSON.parse(read(OUTPUT));
const sourceOf = (cell) => cell.source.join('');
const codeCells = notebook.cells.filter((cell) => cell.cell_type === 'code').map(sourceOf);
const G = (n) => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;
const SUB = G(1);

// The Python that runs the cells, when there is one; the tests that need it are skipped otherwise. On Windows `python3` is often an alias of the Microsoft Store, which crashes
// the Node.js 20 that tries to start it, so `python` is looked for first there.
const python = (process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python']).find((name) => {
  const probe = spawnSync(name, ['--version'], { encoding: 'utf8' });
  return probe.status === 0 && /^Python 3\./.test(`${probe.stdout}${probe.stderr}`);
});
const withPython = python ? {} : { skip: 'Python 3 is not installed' };

// The node that runs these tests also runs the scripts that the notebook starts (it looks for "node" on the PATH).
const pathKey = Object.keys(process.env).find((name) => name.toLowerCase() === 'path') ?? 'PATH';
const withThisNode = { ...process.env, [pathKey]: `${dirname(process.execPath)}${delimiter}${process.env[pathKey] ?? ''}` };

// Runs `code` in the namespace of the notebook's cells that only define things (the parameters, the helpers), the way a kernel has them after Run all reached the first
// cell that does something; `code` sets `result` to what the test wants back (anything JSON can hold). CELL_KINDS tells, for every code cell in order, whether it only defines.
function inNotebook(code) {
  const harness = `
import ast, json, sys
cells = json.loads(sys.stdin.read())
namespace = {"__name__": "notebook_cells"}
kinds = []
for source in cells:
    tree = ast.parse(source)
    defining = all(isinstance(node, (ast.Import, ast.ImportFrom, ast.FunctionDef, ast.ClassDef, ast.Assign, ast.AnnAssign))
                   or (isinstance(node, ast.Expr) and isinstance(node.value, ast.Constant)) for node in tree.body)
    kinds.append(defining)
    if defining:
        exec(compile(source, "<cell>", "exec"), namespace)
namespace["CELL_KINDS"] = kinds
exec(compile(${JSON.stringify(code)}, "<test>", "exec"), namespace)
print("RESULT:" + json.dumps(namespace["result"]))
`;
  const done = spawnSync(python, ['-c', harness], { input: JSON.stringify(codeCells), encoding: 'utf8', timeout: 90_000, env: withThisNode });
  assert.equal(done.status, 0, `${done.stderr}\n${done.stdout}`);
  const line = done.stdout.split('\n').reverse().find((entry) => entry.startsWith('RESULT:'));
  assert.ok(line, `the test code printed no result:\n${done.stdout}`);
  return JSON.parse(line.slice('RESULT:'.length));
}

test('the notebook is nbformat 4 with the metadata of a Fabric Python notebook and one parameters cell that holds every parameter', () => {
  assert.equal(notebook.nbformat, 4);
  assert.equal(notebook.nbformat_minor, 5);
  assert.deepEqual(notebook.metadata.microsoft.language, 'python');
  assert.deepEqual(notebook.metadata.microsoft.language_group, 'jupyter_python');
  assert.equal(notebook.metadata.kernel_info.name, 'jupyter');
  assert.deepEqual(notebook.metadata.dependencies, { lakehouse: {} }, 'no default lakehouse is needed');
  const ids = notebook.cells.map((cell) => cell.id);
  assert.equal(new Set(ids).size, ids.length, 'cell ids are unique');
  for (const cell of notebook.cells) {
    assert.ok(['markdown', 'code'].includes(cell.cell_type));
    assert.match(cell.id, /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
    assert.ok(cell.source.every((line, index) => typeof line === 'string' && (index === cell.source.length - 1 || line.endsWith('\n'))));
    if (cell.cell_type === 'code') {
      assert.equal(cell.execution_count, null);
      assert.deepEqual(cell.outputs, [], 'no output is committed');
    }
  }
  const parameters = notebook.cells.filter((cell) => cell.metadata.tags?.includes('parameters'));
  assert.equal(parameters.length, 1, 'exactly one cell is tagged "parameters"');
  assert.equal(parameters[0], notebook.cells.find((cell) => cell.cell_type === 'code'), 'the parameters cell is the first code cell');
  const text = sourceOf(parameters[0]);
  for (const name of ['mode', 'subscription_id', 'source_zip', 'repo', 'ref', 'github_token_secret', 'environment', 'location', 'model', 'model_version', 'model_capacity', 'fabric_capacity_name', 'workspace_name', 'fuam_workspace', 'fuam_model',
    'skip_fuam', 'capacity_metrics_workspace_id', 'capacity_metrics_model_id', 'capacity_events_uri', 'capacity_events_database', 'allowed_model_ids', 'allow_all_models', 'foundry_endpoint', 'tenant_id', 'sp_client_id_secret', 'sp_client_secret_secret']) {
    assert.match(text, new RegExp(`^${name} = `, 'm'), `${name} is a parameter`);
  }
  assert.match(text, /^mode = "check"/m, 'the first run only reads');
  assert.match(text, /^allowed_model_ids = ""/m, 'the models the app may read are not guessed: blank until the person who deploys chooses');
  assert.match(text, /^allow_all_models = False/m, 'and the opt-out is never the default');
  assert.match(text, /^environment = "cuplanner"/m);
  assert.match(text, /^location = "swedencentral"/m);
  assert.match(text, new RegExp(`^model = "${DEFAULT_MODEL.replace(/\./g, '\\.')}"`, 'm'), 'the model is the default of the scripts: the validated one');
  assert.match(text, /^model_version = ""/m, 'and its version is left to the scripts');
  assert.match(text, /^repo = "aantonellims\/fabric-ai-capacity-planner-rayfin-foundry"/m);
  assert.match(text, /^ref = DEFAULT_REF/m);
  assert.match(text, /^skip_fuam = False/m);
  assert.match(text, /^fuam_workspace = ""/m, 'FUAM\'s workspace is not guessed: it is blank until the person who deploys fills it in');
  assert.match(text, /^fuam_model = "FUAM_Core_SM"/m);
});

test('every code cell is valid Python, and the cells are plain ASCII', withPython, () => {
  for (const [index, source] of codeCells.entries()) {
    const done = spawnSync(python, ['-c', 'import ast,sys; ast.parse(sys.stdin.read())'], { input: source, encoding: 'utf8' });
    assert.equal(done.status, 0, `code cell ${index + 1} is not valid Python:\n${done.stderr}`);
  }
  for (const [index, cell] of notebook.cells.entries()) assert.doesNotMatch(sourceOf(cell), /[^\x00-\x7f]/, `cell ${index + 1} holds a character outside ASCII`);
});

// What a secret or a tenant looks like in text: a token, a key, a long random-looking quoted value, an id, or a literal assigned to a name that says it is a secret.
const SECRET_SHAPES = [
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, 'a JSON web token'],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/, 'a GitHub token'],
  [/github_pat_[A-Za-z0-9_]{20,}/, 'a GitHub token'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'a private key'],
  [/['"](?=[A-Za-z0-9+/_-]*\d)(?=[A-Za-z0-9+/_-]*[A-Z])(?=[A-Za-z0-9+/_-]*[a-z])[A-Za-z0-9+/_-]{32,}={0,2}['"]/, 'a long random-looking string'],
  [/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i, 'an id'],
  [/(?:password|secret|token|api_?key)\w*\s*=\s*["'][^"'\s]{6,}["']/i, 'a literal assigned to a secret'],
];
const secretsIn = (text) => SECRET_SHAPES.filter(([shape]) => shape.test(text)).map(([, what]) => what);

test('no cell holds anything that looks like a secret or an id, and the detector does find one', () => {
  assert.ok(secretsIn(`x = "ghp_${'a1B2'.repeat(8)}"`).includes('a GitHub token'));
  assert.ok(secretsIn('client_secret = "hunter2hunter2"').includes('a literal assigned to a secret'));
  assert.ok(secretsIn(`id = "${G(0)}"`).includes('an id'));
  assert.ok(secretsIn('key = "Zm9vYmFyMTIzNDU2Nzg5MEFCQ0RFRkdISUpLTE1OTw"').includes('a long random-looking string'));
  assert.ok(secretsIn(`token = "eyJhbGciOiJIUzI1NiJ9.${'abcdefghij'.repeat(3)}"`).includes('a JSON web token'));
  assert.deepEqual(secretsIn('repo = "aantonellims/fabric-ai-capacity-planner-rayfin-foundry"'), [], 'a repository name is not a secret');
  assert.deepEqual(secretsIn('github_token_secret = ""'), [], 'a blank parameter is not a secret');
  const found = notebook.cells.map((cell, index) => [index + 1, secretsIn(sourceOf(cell))]).filter(([, what]) => what.length);
  assert.deepEqual(found, [], 'cells that look as if they hold a secret (cell number, what)');
});

test('the committed notebook is what the generator produces from its source, and --check says so', () => {
  assert.equal(read(OUTPUT), notebookText(read(SOURCE)), 'run: node scripts/build-deploy-notebook.mjs');
  const check = spawnSync(process.execPath, [join(root, 'scripts', 'build-deploy-notebook.mjs'), '--check'], { encoding: 'utf8' });
  assert.equal(check.status, 0, check.stderr);
  const help = spawnSync(process.execPath, [join(root, 'scripts', 'build-deploy-notebook.mjs'), '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /^Usage: node scripts\/build-deploy-notebook\.mjs/);
});

test('the generator reads the percent format and refuses a source it cannot read', () => {
  const cells = parseCells('# header\n\n# %% [markdown]\n# # Title\n#\n# text\n\n# %% tags=["parameters"]\na = 1\n\n# %%\nprint(a)\n\n');
  assert.deepEqual(cells.map((cell) => cell.type), ['markdown', 'code', 'code']);
  assert.deepEqual(cells[0].lines, ['# Title', '', 'text']);
  assert.deepEqual(cells[1].tags, ['parameters']);
  const twice = buildNotebook('# %% tags=["parameters"]\na = 1\n\n# %%\nprint(1)\n\n# %%\nprint(1)\n').cells;
  assert.equal(new Set(twice.map((cell) => cell.id)).size, 3, 'two cells with the same text still get different ids');
  assert.deepEqual(buildNotebook('# %% tags=["parameters"]\na = 1\nb = 2\n').cells[0].source, ['a = 1\n', 'b = 2']);
  assert.throws(() => parseCells('# %% [markdown]\nnot a comment\n# %% tags=["parameters"]\na = 1'), /has to start with "# "/);
  assert.throws(() => parseCells('# %% nope\nx\n'), /not a cell header/);
  assert.throws(() => parseCells('# %%\nx = 1\n'), /tagged "parameters"/);
  assert.throws(() => parseCells('print(1)\n# %% tags=["parameters"]\nx = 1'), /only comments/);
  assert.throws(() => parseCells('# %% tags=["parameters"]\n\n# %%\nx = 1'), /empty/);
  assert.throws(() => parseCells('# %% [markdown] tags=["parameters"]\n# x'), /cannot have tags/);
});

test('the cells that define things only define them, so that the tests and Run all see the same code', withPython, () => {
  const kinds = inNotebook('result = CELL_KINDS');
  assert.equal(kinds.length, codeCells.length);
  codeCells.forEach((source, index) => {
    if (/^def |^class /m.test(source)) assert.ok(kinds[index], `code cell ${index + 1} defines functions and also does something`);
  });
  assert.ok(kinds[0], 'the parameters cell only assigns');
  assert.ok(kinds.includes(false), 'some cells do the work');
});

// A value the notebook has to refuse, and a word that its message has to contain.
const PARAMETER_PROBLEMS = [
  [{ mode: 'destroy' }, 'mode'],
  [{ environment: 'Bad_Name' }, 'environment'],
  [{ repo: 'not-a-repo' }, 'repo'],
  [{ ref: 'main; rm -rf' }, 'ref'],
  [{ subscription_id: 'not-a-guid' }, 'subscription_id'],
  [{ mode: 'deploy', subscription_id: '' }, 'deploy needs subscription_id'],
  [{ tenant_id: 'a b' }, 'tenant_id'],
  [{ location: 'Sweden Central' }, 'location'],
  [{ model: 'gpt-5.5' }, 'model must be one of gpt-6.1-terra, gpt-6.1-sol'],
  [{ model: 'gpt-6.1-sol; rm' }, 'model must be one of'],
  [{ model_version: 'a b' }, 'model_version'],
  [{ model_version: 'v'.repeat(33) }, 'model_version'],
  [{ model_capacity: '0' }, 'model_capacity'],
  [{ model_capacity: 'lots' }, 'model_capacity'],
  [{ workspace_name: 'x'.repeat(257) }, 'workspace_name'],
  [{ workspace_name: 'two\nlines' }, 'workspace_name'],
  [{ mode: 'deploy', subscription_id: SUB }, 'deploy needs fuam_workspace'],
  [{ mode: 'deploy', subscription_id: SUB, fuam_workspace: '   ' }, 'deploy needs fuam_workspace'],
  [{ skip_fuam: true, fuam_workspace: 'FUAM' }, 'skip_fuam cannot be combined'],
  [{ fuam_workspace: 'x'.repeat(257) }, 'fuam_workspace must be a name'],
  [{ fuam_workspace: 'FUAM', fuam_model: 'two\nlines' }, 'fuam_model must be a name'],
  [{ capacity_metrics_model_id: G(3) }, 'go together'],
  [{ capacity_events_uri: 'https://example.com' }, 'capacity_events_uri'],
  [{ capacity_events_database: 'Capacity Utilization' }, 'needs capacity_events_uri'],
  [{ allowed_model_ids: `${G(2)},nope` }, 'allowed_model_ids'],
  [{ allowed_model_ids: `${G(2)},` }, 'allowed_model_ids must be semantic model ids'],
  [{ allowed_model_ids: Array.from({ length: 101 }, (_, index) => `${String(index).padStart(8, '0')}-0000-4000-8000-000000000000`).join(',') }, 'at most 100 are accepted'],
  [{ allow_all_models: true }, 'not both'],
  [{ mode: 'check', allowed_model_ids: '' }, 'set allowed_model_ids to the ids of the models'],
  [{ mode: 'deploy', subscription_id: SUB, fuam_workspace: 'FUAM', allowed_model_ids: '' }, 'allow_all_models = True'],
  [{ mode: 'deploy', subscription_id: SUB, fuam_workspace: 'FUAM', allowed_model_ids: '' }, 'the GUID after /semanticmodels/'],
  [{ foundry_endpoint: 'https://example.com/api/projects/p' }, 'foundry_endpoint'],
  [{ source_zip: 'builtin/missing.zip' }, 'source_zip'],
  [{ github_token_secret: 'ghp_notaurl' }, 'github_token_secret'],
  [{ sp_client_id_secret: 'https://v.vault.azure.net/secrets/a', tenant_id: G(2) }, 'go together'],
  [{ sp_client_id_secret: 'https://v.vault.azure.net/secrets/a', sp_client_secret_secret: 'https://v.vault.azure.net/secrets/b' }, 'needs tenant_id'],
];

test('the parameters are checked before anything is done, and the defaults are valid once the models the app may read are chosen', withPython, () => {
  const outcome = inNotebook(`
defaults = {name: globals()[name] for name in PARAMETER_NAMES}
defaults["skip_fuam"] = skip_fuam
defaults["allow_all_models"] = allow_all_models
# The shipped parameters with the one choice that a check or a deployment needs: the models the app may read.
chosen = {**defaults, "allowed_model_ids": "${G(2)}"}
def attempt_with(base, changes):
    try:
        read_parameters({**base, **changes})
        return None
    except ValueError as error:
        return str(error)
def problem(changes):
    return attempt_with(chosen, changes)
result = {"shipped": attempt_with(defaults, {}), "defaults": problem({}), "bad": [problem(changes) for changes in json.loads(${JSON.stringify(JSON.stringify(PARAMETER_PROBLEMS.map(([changes]) => changes)))})],
          "good": problem({"mode": "deploy", "subscription_id": "${SUB}", "tenant_id": "contoso.onmicrosoft.com", "github_token_secret": "https://v.vault.azure.net/secrets/token/0123",
                           "fabric_capacity_name": "My Capacity", "capacity_events_uri": "https://abc.z1.kusto.fabric.microsoft.com/", "allowed_model_ids": "${G(2)}, ${G(3)}",
                           "foundry_endpoint": "https://aif-x.services.ai.azure.com/api/projects/x_1/", "fuam_workspace": "FUAM Monitoring"}),
          "without_fuam": problem({"mode": "deploy", "subscription_id": "${SUB}", "skip_fuam": True}),
          "checked_blank": problem({"mode": "check", "subscription_id": "${SUB}"}),
          "all_models": attempt_with(defaults, {"mode": "deploy", "subscription_id": "${SUB}", "fuam_workspace": "FUAM", "allow_all_models": True}),
          "other_modes": [attempt_with(defaults, {"mode": mode}) for mode in ("update-agents", "selftest")],
          "flags": [read_parameters({**chosen, "skip_fuam": value})["skip_fuam"] for value in (True, "true", "Yes", "1", False, "no", "", None)],
          "all_flags": [read_parameters({**defaults, "mode": "selftest", "allow_all_models": value})["allow_all_models"] for value in (True, "true", "Yes", "1", False, "no", "", None)]}
`);
  assert.match(outcome.shipped, /^Fix the parameters cell:\n- the app has to be told which semantic models it may read/, 'as shipped, even the first check is refused until the models are chosen');
  assert.equal(outcome.shipped.split('\n').length, 2, 'and that is the only thing that is wrong with the shipped parameters');
  assert.match(outcome.shipped, /set allowed_model_ids to the ids of the models.*allow_all_models = True.*GUID after \/semanticmodels\/ \(or \/datasets\/\).*GUID after \/groups\/ is its workspace.*every user of the app run model inspection, value look-ups and test queries on every semantic model that you, the person who deploys, can read/s);
  assert.equal(outcome.defaults, null, 'with the models chosen the first run is a check, which says where FUAM is readable');
  assert.equal(outcome.good, null);
  assert.equal(outcome.without_fuam, null, 'a deployment may go without FUAM when it says so');
  assert.equal(outcome.checked_blank, null, 'a check does not need FUAM\'s workspace: it is what tells where FUAM is readable');
  assert.equal(outcome.all_models, null, 'allow_all_models = True is a choice');
  assert.deepEqual(outcome.other_modes, [null, null], 'updating the agents and the self-test do not read or set the models, so they do not need the choice');
  assert.deepEqual(outcome.flags, [true, true, true, true, false, false, false, false]);
  assert.deepEqual(outcome.all_flags, [true, true, true, true, false, false, false, false]);
  PARAMETER_PROBLEMS.forEach(([changes, wanted], index) => {
    const message = outcome.bad[index] ?? '';
    assert.match(message, /^Fix the parameters cell/, `${JSON.stringify(changes)} is refused`);
    assert.ok(message.includes(wanted), `the message names what is wrong (${wanted}): ${message}`);
  });
});

// The command lines that the notebook builds are parsed by the parsers of the scripts themselves, which also say what each option sets.
test('the options the notebook passes are the options the scripts accept, and they set what the parameters say', withPython, () => {
  const commands = inNotebook(`
defaults = {name: globals()[name] for name in PARAMETER_NAMES}
defaults["skip_fuam"] = skip_fuam
defaults["allow_all_models"] = allow_all_models
full = read_parameters({**defaults, "mode": "deploy", "subscription_id": "${SUB}", "tenant_id": "contoso.onmicrosoft.com", "environment": "contoso", "location": "westeurope",
                        "model": "gpt-6.1-sol", "model_version": "2026-09-30", "model_capacity": 300, "fabric_capacity_name": "My Capacity", "workspace_name": "My Planner Workspace", "fuam_workspace": "FUAM Monitoring", "fuam_model": "My FUAM Core",
                        "capacity_metrics_workspace_id": "${G(4)}", "capacity_metrics_model_id": "${G(5)}", "capacity_events_uri": "https://abc.z1.kusto.fabric.microsoft.com",
                        "capacity_events_database": "Capacity Utilization", "allowed_model_ids": "${G(3)},${G(5)}", "foundry_endpoint": "https://aif-x.services.ai.azure.com/api/projects/x"})
without_fuam = read_parameters({**defaults, "subscription_id": "${SUB}", "skip_fuam": True, "allowed_model_ids": "${G(3)}"})
all_models = read_parameters({**defaults, "mode": "deploy", "subscription_id": "${SUB}", "skip_fuam": True, "allow_all_models": True})
blank = read_parameters({**defaults, "allowed_model_ids": "${G(2)}"})
scripts = ("preflight", "provision", "deploy-rayfin", "deploy-agents")
result = {"full": {name: script_command(name, full) for name in scripts}, "without_fuam": {name: script_command(name, without_fuam) for name in scripts},
          "all_models": {name: script_command(name, all_models) for name in scripts},
          "blank": {name: script_command(name, blank) for name in scripts}, "what_if": script_command("provision", full, ["--what-if"]),
          "teardown": teardown_command("contoso"), "preflight_extra": [preflight_extra(full), preflight_extra(blank)]}
`);
  const argv = (command, script) => {
    assert.deepEqual(command.slice(0, 2), ['node', `scripts/${script}.mjs`]);
    return command.slice(2);
  };
  const { full, blank } = commands;

  const preflight = parseArgs(argv(full.preflight, 'preflight'));
  assert.deepEqual([preflight.subscription, preflight.environment, preflight.location, preflight.modelCapacity, preflight.capacityName, preflight.fuamWorkspace, preflight.fuamModel, preflight.capacityEventsUri],
    [SUB, 'contoso', 'westeurope', '300', 'My Capacity', 'FUAM Monitoring', 'My FUAM Core', 'https://abc.z1.kusto.fabric.microsoft.com']);
  assert.equal(preflight.allowedModels, `${G(3)},${G(5)}`, 'the check looks up the models the notebook was told about');
  assert.deepEqual(optionProblems(preflight), [], 'what the notebook passes is valid for the scripts');
  const provision = parseArgs(argv(full.provision, 'provision'), 'provision');
  assert.deepEqual([provision.subscription, provision.environment, provision.location, provision.modelCapacity, provision.modelCapacityAuto], [SUB, 'contoso', 'westeurope', '300', false]);
  assert.deepEqual([provision.model, provision.modelVersion, preflight.model, preflight.modelVersion], ['gpt-6.1-sol', '2026-09-30', 'gpt-6.1-sol', '2026-09-30'], 'the model and its version reach the checks and step 1');
  assert.deepEqual(optionProblems(provision, 'provision'), [], 'a listed model is accepted by the scripts');
  assert.ok(!argv(full['deploy-rayfin'], 'deploy-rayfin').includes('--model') && !argv(full['deploy-agents'], 'deploy-agents').includes('--model'), 'step 2 and the agent do not take the model');
  const rayfin = parseArgs(argv(full['deploy-rayfin'], 'deploy-rayfin'), 'rayfin');
  assert.deepEqual([rayfin.subscription, rayfin.environment, rayfin.capacityName, rayfin.workspaceName, rayfin.fuamWorkspace, rayfin.fuamModel], [SUB, 'contoso', 'My Capacity', 'My Planner Workspace', 'FUAM Monitoring', 'My FUAM Core']);
  assert.deepEqual([rayfin.capacityMetricsWorkspaceId, rayfin.capacityMetricsModelId, rayfin.capacityEventsUri, rayfin.capacityEventsDatabase, rayfin.allowedModels, rayfin.foundryEndpoint],
    [G(4), G(5), 'https://abc.z1.kusto.fabric.microsoft.com', 'Capacity Utilization', `${G(3)},${G(5)}`, 'https://aif-x.services.ai.azure.com/api/projects/x']);
  assert.deepEqual(optionProblems(rayfin, 'rayfin'), []);
  assert.ok(!argv(full.provision, 'provision').includes('--workspace-name') && !argv(full.preflight, 'preflight').includes('--workspace-name'), 'only step 2 takes the workspace name');
  assert.ok(!argv(full.provision, 'provision').includes('--allowed-models'), 'step 1 does not take the models the app may read');
  assert.equal(parseAgentArgs(argv(full['deploy-agents'], 'deploy-agents')).environment, 'contoso');
  assert.equal(parseArgs(argv(commands.what_if, 'provision'), 'provision').whatIf, true);
  assert.equal(parseArgs(argv(commands.without_fuam['deploy-rayfin'], 'deploy-rayfin'), 'rayfin').skipFuam, true);
  assert.equal(parseArgs(argv(commands.without_fuam.preflight, 'preflight')).skipFuam, true);
  for (const [script, phase] of [['preflight', 'all'], ['deploy-rayfin', 'rayfin']]) {
    const words = argv(commands.without_fuam[script], script);
    assert.ok(!words.some((word) => word.startsWith('--fuam-')), `${script}: a deployment without FUAM names no FUAM, even with the default model name of the parameters cell`);
    assert.deepEqual(optionProblems(parseArgs(words, phase), phase), [], script);
  }
  // allow_all_models = True is passed as the switch, never as a list, and the scripts accept it for the two that take it.
  for (const [script, phase] of [['preflight', 'all'], ['deploy-rayfin', 'rayfin']]) {
    const words = argv(commands.all_models[script], script);
    assert.ok(words.includes('--allow-all-models') && !words.includes('--allowed-models'), script);
    const options = parseArgs(words, phase);
    assert.equal(options.allowAllModels, true, script);
    assert.deepEqual(optionProblems(options, phase), [], script);
  }
  assert.ok(!argv(commands.all_models.provision, 'provision').includes('--allow-all-models'), 'step 1 does not take it');

  // Each step gets only the options of its own step, so the other step's refusal ("belongs to step 2") never happens.
  for (const option of argv(full.provision, 'provision').filter((word) => word.startsWith('--'))) assert.ok(!STEP_TWO_OPTIONS.includes(option.slice(2)), option);
  for (const option of argv(full['deploy-rayfin'], 'deploy-rayfin').filter((word) => word.startsWith('--'))) assert.ok(!STEP_ONE_OPTIONS.includes(option.slice(2)), option);

  // A blank parameter leaves its option out, so the script's own default applies: the recommended capacity, which the prerequisite checks may lower to the quota that is free.
  assert.deepEqual(argv(blank.provision, 'provision'), ['--environment', 'cuplanner', '--location', 'swedencentral', '--model', 'gpt-6.1-terra']);
  assert.deepEqual(argv(blank['deploy-rayfin'], 'deploy-rayfin'), ['--environment', 'cuplanner', '--allowed-models', G(2)]);
  assert.deepEqual(argv(blank.preflight, 'preflight'), ['--environment', 'cuplanner', '--location', 'swedencentral', '--model', 'gpt-6.1-terra', '--allowed-models', G(2)]);
  const unset = parseArgs(argv(blank.provision, 'provision'), 'provision');
  assert.deepEqual([unset.modelCapacity, unset.modelCapacityAuto], ['600', true]);
  assert.equal(parseArgs(argv(blank['deploy-rayfin'], 'deploy-rayfin'), 'rayfin').workspaceName, 'AI Capacity Planner', 'a blank workspace_name leaves the default workspace of the script');

  // With a project of your own only the Fabric app is deployed, and the checks of the Azure part are left out.
  assert.deepEqual(commands.preflight_extra, [['--skip-azure', '--skip-agents'], []]);

  // The removal command is shown as text; it is a command that teardown accepts.
  const [node, script, ...rest] = commands.teardown.split(' ');
  assert.deepEqual([node, script], ['node', 'scripts/teardown.mjs']);
  assert.deepEqual(parseTeardownArgs(rest), { environment: 'contoso', yes: true });
});

test('the models the notebook accepts are the models the scripts deploy, and the first of them is the default', withPython, () => {
  const names = inNotebook('result = list(MODEL_NAMES)');
  assert.deepEqual(names, Object.keys(MODELS), 'a model added to scripts/lib/model.mjs is added to MODEL_NAMES of the notebook');
  assert.equal(names[0], DEFAULT_MODEL);
});

test('the tools the notebook installs are pinned in one place: the Azure CLI at its version, and azd from the archive of its release with its SHA-256', withPython, () => {
  const outcome = inNotebook(`
import tempfile
from pathlib import Path
seen = {"download": [], "pip": None}
def fake_download(url, destination, headers=None, sha256=None):
    seen["download"].append({"url": url, "sha256": sha256})
    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_bytes(b"archive")
    return 7
def fake_unpack(archive, folder):
    (folder / "azd-linux-amd64").write_bytes(b"binary")
class Halt(Exception):
    pass
def fake_run(command, label, **kwargs):
    if "pip" in command:
        seen["pip"] = command
        raise Halt()
download = fake_download
unpack_tar = fake_unpack
TOOLS = Path(tempfile.mkdtemp())
tags = {}
for arch in ("x64", "arm64"):
    platform_tags = lambda arch=arch: ("linux", arch)
    install_azd(TOOLS / f"azd-{arch}")
run = fake_run
try:
    install_azure_cli()
except Halt:
    pass
result = {"pins": [AZ_PIN, AZD_PIN], "sha": AZD_SHA256, "seen": seen, "min": [list(MIN_AZ), list(MIN_AZD)]}
`);
  assert.match(outcome.pins[0], /^\d+\.\d+\.\d+$/);
  assert.match(outcome.pins[1], /^\d+\.\d+\.\d+$/);
  assert.deepEqual(outcome.pins, ['2.94.1', '1.40.1'], 'the versions the deployment was validated with (pins.txt of the release)');
  assert.deepEqual(Object.keys(outcome.sha), ['x64', 'arm64']);
  for (const digest of Object.values(outcome.sha)) assert.match(digest, /^[0-9a-f]{64}$/);
  const base = 'https://azuresdkartifacts.z5.web.core.windows.net/azd/standalone/release/1.40.1';
  assert.deepEqual(outcome.seen.download, [
    { url: `${base}/azd-linux-amd64.tar.gz`, sha256: outcome.sha.x64 },
    { url: `${base}/azd-linux-arm64.tar.gz`, sha256: outcome.sha.arm64 },
  ], 'the archive of the pinned release (not "stable", which moves), checked against its digest');
  assert.equal(outcome.seen.pip.at(-1), 'azure-cli==2.94.1', 'pip installs the pinned version');
  for (const [pin, minimum] of [[outcome.pins[0], outcome.min[0]], [outcome.pins[1], outcome.min[1]]]) {
    const parts = pin.split('.').map(Number);
    assert.ok(parts[0] > minimum[0] || (parts[0] === minimum[0] && parts[1] >= minimum[1]), `${pin} is not older than what the scripts need`);
  }
});

test('the version of the project that the notebook downloads by default is one constant of the parameters cell: main, or the tag of this version', () => {
  const parameters = sourceOf(notebook.cells.find((cell) => cell.cell_type === 'code' && cell.metadata.tags?.includes('parameters')));
  const defaults = [...parameters.matchAll(/^DEFAULT_REF = "([^"]+)"/gm)];
  assert.equal(defaults.length, 1, 'DEFAULT_REF is set once');
  const version = JSON.parse(read(join(root, 'package.json'))).version;
  assert.ok(defaults[0][1] === 'main' || defaults[0][1] === `v${version}`, `DEFAULT_REF is "main" or "v${version}", not "${defaults[0][1]}"`);
  assert.match(parameters, /^ref = DEFAULT_REF\b/m, 'the parameter ref takes it, and nothing else names a ref');
  const others = codeCells.filter((cell) => !cell.includes('DEFAULT_REF = ')).join('\n');
  assert.doesNotMatch(others, /["']main["']/, 'no other cell holds a ref of its own');
});

test('the scripts that the self-test starts all start', withPython, () => {
  const source = codeCells.find((cell) => cell.includes('def check_scripts_load'));
  const names = [...source.match(/names = \(([^)]*)\)/)[1].matchAll(/"([a-z-]+)"/g)].map((match) => match[1]);
  assert.ok(names.length >= 6 && names.includes('deploy') && names.includes('smoke') && names.includes('teardown'), `the self-test starts ${names.join(', ')}`);
  for (const name of names) {
    const done = spawnSync(process.execPath, [join(root, 'scripts', `${name}.mjs`), '--help'], { cwd: root, encoding: 'utf8', timeout: 60_000 });
    assert.equal(done.status, 0, `node scripts/${name}.mjs --help: ${done.stderr}`);
    assert.match(done.stdout, /Usage/i, `node scripts/${name}.mjs --help prints its usage`);
  }
});

test('removing a deployment is one call that runs the teardown script and returns nothing, so that its cell shows no value (D-020)', withPython, () => {
  const outcome = inNotebook(`
from types import SimpleNamespace
calls = []
def fake_run(command, label, cwd=None, **kwargs):
    calls.append({"command": command, "label": label, "cwd": str(cwd)})
    return SimpleNamespace(code=0, lines=["Deleted"], stopped=False)
run = fake_run
REPO_DIR = "/the/project"
result = {"returned": [remove_deployment("cuplanner"), remove_deployment("team", delete_workspace=True)], "calls": calls}
`);
  assert.deepEqual(outcome.returned, [null, null], 'nothing is returned, so a cell that ends with the call has nothing to echo');
  assert.deepEqual(outcome.calls[0], { command: ['node', 'scripts/teardown.mjs', '--environment', 'cuplanner', '--yes'], label: 'teardown', cwd: '/the/project' });
  assert.deepEqual(outcome.calls[1].command.slice(-2), ['--yes', '--delete-workspace']);
  assert.deepEqual(parseTeardownArgs(outcome.calls[1].command.slice(2)), { environment: 'team', yes: true, deleteWorkspace: true }, 'the command is one that teardown accepts');
});

test('the self-test ends the way its verdict says: a problem raises an error, a pass ends the cell normally (no failed cell in Run all), and only a pipeline is given the report as an exit value (D-020)', withPython, () => {
  const outcome = inNotebook(`
from types import SimpleNamespace
p = {"mode": "selftest"}
def finishing(results, utils):
    RESULTS.clear()
    RESULTS.extend(results)
    globals()["notebookutils"] = utils
    exits = []
    if utils is not None:
        utils.notebook = SimpleNamespace(exit=lambda value: exits.append(value))
    try:
        finish_selftest(p)
        return {"raised": None, "exits": exits}
    except RuntimeError as error:
        return {"raised": str(error).split("\\n")[0], "exits": exits}
good = [{"step": "scripts", "ok": True, "detail": "all start", "seconds": 1.0}]
bad = good + [{"step": "device-code", "ok": False, "detail": "no code", "seconds": 2.0}]
def utils_of(for_pipeline):
    return SimpleNamespace(runtime=SimpleNamespace(context={"isForPipeline": for_pipeline}))
result = {"pass_interactive": finishing(good, utils_of(False)), "pass_pipeline": finishing(good, utils_of(True)), "pass_unknown": finishing(good, SimpleNamespace()), "pass_outside": finishing(good, None),
          "fail_interactive": finishing(bad, utils_of(False)), "fail_pipeline": finishing(bad, utils_of(True))}
`);
  for (const where of ['pass_interactive', 'pass_unknown', 'pass_outside']) assert.deepEqual(outcome[where], { raised: null, exits: [] }, `${where}: the cell ends normally and nothing is exited`);
  assert.equal(outcome.pass_pipeline.raised, null);
  assert.equal(outcome.pass_pipeline.exits.length, 1, 'a pipeline reads the report as the exit value');
  assert.match(outcome.pass_pipeline.exits[0], /^SELFTEST PASSED after \d+ s\n/);
  for (const where of ['fail_interactive', 'fail_pipeline']) {
    assert.match(outcome[where].raised, /^SELFTEST FOUND 1 PROBLEM\(S\) after \d+ s$/, `${where}: a problem is an error, so a job fails`);
    assert.deepEqual(outcome[where].exits, [], 'and nothing is exited');
  }
  const cells = codeCells.join('\n');
  assert.match(cells, /if p\["mode"\] == "selftest":\n {4}say\("The self-test is over/, 'the cells after the self-test do nothing in that mode: no deployment summary is printed for it');
});

test('the helpers that cannot be tried without Fabric do what they should: versions, the Node.js archive, Key Vault addresses, secrets in output', withPython, () => {
  const shasums = [`${'a'.repeat(64)}  node-v24.11.1-darwin-arm64.tar.gz`, `${'b'.repeat(64)}  node-v24.11.1-linux-arm64.tar.gz`, `${'c'.repeat(64)}  node-v24.11.1-linux-x64.tar.gz`, `${'d'.repeat(64)}  node-v24.11.1-linux-x64.tar.xz`, ''].join('\n');
  const outcome = inNotebook(`
def refusal(call):
    try:
        call()
        return None
    except (ValueError, RuntimeError) as error:
        return str(error)
shasums = ${JSON.stringify(shasums)}
result = {
  "versions": [parse_version("azd version 1.37.3 (commit abc)"), parse_version("none"), parse_version(None)],
  "at_least": [at_least((2, 50, 0), MIN_AZ), at_least((2, 49, 9), MIN_AZ), at_least(None, MIN_AZ), at_least((1, 37, 0), MIN_AZD), at_least((1, 36, 5), MIN_AZD)],
  "node": [supported_node("v20.19.0"), supported_node("v20.18.9"), supported_node("v22.12.0"), supported_node("v22.11.9"), supported_node("v24.0.0"), supported_node("v24.11.1"), supported_node("v18.0.0"), supported_node("v23.1.0"), supported_node("v26.1.0"), supported_node("")],
  "floors": {str(major): list(floor) for major, floor in NODE_FLOORS.items()},
  "archive": [pick_node_archive(shasums, "x64"), pick_node_archive(shasums, "arm64")],
  "no_archive": refusal(lambda: pick_node_archive("", "x64")),
  "vault": [parse_secret_url("https://v.vault.azure.net/secrets/token/0123"), parse_secret_url("https://v.vault.azure.net/secrets/token")],
  "bad_vault": [refusal(lambda: parse_secret_url(url)) for url in ("ghp_abc", "http://v.vault.azure.net/secrets/a", "https://v.vault.azure.net/keys/a", "https://v.vault.azure.net/secrets")],
  "hidden": [hide_secrets("Authorization: Bearer abcdefghijklmnop1234567890"), hide_secrets("token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc"), hide_secrets("a normal line")],
}
`);
  assert.deepEqual(outcome.versions, [[1, 37, 3], null, null]);
  assert.deepEqual(outcome.at_least, [true, false, false, true, false]);
  assert.deepEqual(outcome.node, [true, false, true, false, true, true, false, false, false, false], 'only the lines of Node.js that the project supports, from the oldest version of each that builds the app');
  assert.deepEqual(outcome.floors, Object.fromEntries(Object.entries(NODE_FLOORS).map(([major, floor]) => [major, floor])), 'the notebook has the floors of scripts/preflight.mjs');
  assert.deepEqual(outcome.archive, [['node-v24.11.1-linux-x64.tar.gz', 'c'.repeat(64)], ['node-v24.11.1-linux-arm64.tar.gz', 'b'.repeat(64)]], 'the Linux tar.gz of the right architecture, with its checksum');
  assert.match(outcome.no_archive, /lists no Linux x64 archive/);
  assert.deepEqual(outcome.vault, [['https://v.vault.azure.net/', 'token'], ['https://v.vault.azure.net/', 'token']]);
  for (const message of outcome.bad_vault) assert.match(message, /is not an Azure Key Vault secret URL/);
  assert.equal(outcome.hidden[0], 'Authorization: Bearer [token hidden]');
  assert.equal(outcome.hidden[1], 'token [token hidden]');
  assert.equal(outcome.hidden[2], 'a normal line');
});

test('a command is run with its output shown as it arrives, a failure stops with the end of its own output, and a token never appears in it', withPython, () => {
  const outcome = inNotebook(`
import io, contextlib
def shown(call):
    buffer = io.StringIO()
    with contextlib.redirect_stdout(buffer):
        try:
            value = call()
            error = None
        except StepFailed as failure:
            value, error = None, str(failure)
    return buffer.getvalue(), value, error
node = ["node", "-e"]
quiet_out, ok, no_error = shown(lambda: run(node + ["console.log('one'); console.log('Bearer ' + 'abcdefghij'.repeat(4))"], "a command"))
fail_out, _, failure = shown(lambda: run(node + ["console.log('start'); console.error('the reason'); process.exit(3)"], "a failing command"))
stop_out, stopped, _ = shown(lambda: run(node + ["console.log('first'); console.log('second'); setTimeout(() => {}, 20000)"], "a stoppable command", on_line=lambda line: line == "first"))
missing = shown(lambda: run(["no-such-program-anywhere"], "a missing program"))
result = {"out": quiet_out, "code": ok.code, "no_error": no_error, "fail_error": failure, "stopped": [stopped.stopped, stopped.code != 0], "missing": missing[2]}
`);
  assert.match(outcome.out, /one\n.*Bearer \[token hidden\]/s);
  assert.doesNotMatch(outcome.out, /abcdefghijabcdefghij/, 'the token that the command printed is hidden');
  assert.equal(outcome.code, 0);
  assert.equal(outcome.no_error, null);
  assert.match(outcome.fail_error, /a failing command stopped with exit code 3\. The end of its output:\nstart\nthe reason/);
  assert.deepEqual(outcome.stopped, [true, true], 'a command can be stopped from its output');
  assert.match(outcome.missing, /a missing program: no-such-program-anywhere was not found on the PATH/);
});

test('what the closing text says follows from the mode, and the state that holds the reader\'s secret is read for its facts only', withPython, () => {
  const outcome = inNotebook(`
import json, tempfile
from pathlib import Path
base = {name: globals()[name] for name in PARAMETER_NAMES}
def lines(mode, facts, output=()):
    return summary_lines({**base, "mode": mode}, facts, list(output))
facts = {"app": "https://app.example/x", "workspace_id": "ws", "resource_group": "rg-x", "foundry_endpoint": "https://a.services.ai.azure.com/api/projects/p", "fuam": 'FUAM_Core_SM in "FUAM"',
         "allowed_models": "2 semantic models", "capacity_events": "Capacity Utilization", "capacity_events_expires": "2027-02-01", "state_file": "/tmp/state.json"}
folder = Path(tempfile.mkdtemp())
REPO_DIR = folder
(folder / "infra" / ".deployment" / "cuplanner").mkdir(parents=True)
(folder / "infra" / ".deployment" / "cuplanner" / "state.json").write_text(json.dumps({
    "azure": {"resourceGroupName": "rg-x", "projectEndpoint": "https://a.services.ai.azure.com/api/projects/p"},
    "rayfin": {"portalUrl": "https://app.example/x", "workspaceId": "ws", "foundryEndpoint": "https://b.services.ai.azure.com/api/projects/q"},
    "fuam": {"modelName": "FUAM_Core_SM", "workspaceName": "FUAM"},
    "allowedModels": {"mode": "list", "ids": ["${G(2)}", "${G(3)}"]},
    "capacityEvents": {"database": "Capacity Utilization", "secretExpires": "2027-02-01", "clientSecret": "THE-CLIENT-SECRET"}}))
read = state_facts("cuplanner")
all_models = describe_allowed_models({"mode": "all"})
result = {"check": lines("check", {}), "update": lines("update-agents", {}), "deploy": lines("deploy", facts, ["noise", "Done. Open the app in Fabric:", "https://app.example/x"]),
          "skipped": lines("deploy", {"app": "https://app.example/x"}), "facts": read, "none": state_facts("nothere"), "teardown": teardown_command("cuplanner"),
          "described": [describe_allowed_models(None), describe_allowed_models({}), all_models, describe_allowed_models({"mode": "list", "ids": ["${G(2)}"]}), describe_allowed_models({"mode": "list", "ids": []})]}
`);
  assert.match(outcome.check.join('\n'), /nothing was created.*set mode = "deploy"/s);
  assert.match(outcome.update.join('\n'), /agent of the environment cuplanner are up to date/);
  const deployed = outcome.deploy.join('\n');
  assert.match(deployed, /App address:\s+https:\/\/app\.example\/x/);
  assert.match(deployed, /FUAM_Core_SM in "FUAM"/);
  assert.match(deployed, /Models the app may read: 2 semantic models/);
  assert.equal(outcome.facts.allowed_models, '2 semantic models', 'the recorded choice is read for its count, never printed as ids of a list that could be long');
  assert.deepEqual(outcome.described, [null, null, 'every semantic model you can read (allow_all_models)', '1 semantic model', null]);
  assert.match(deployed, /Capacity Events:\s+Capacity Utilization \(its reader's secret expires on 2027-02-01/);
  assert.match(deployed, /What the deployment script reported at its end:\nDone\. Open the app in Fabric:/);
  assert.doesNotMatch(deployed, /noise/, 'only what follows the closing line of the script is repeated');
  assert.match(deployed, /node scripts\/teardown\.mjs --environment cuplanner --yes/);
  assert.match(deployed, /\n {2}remove_deployment\("cuplanner"\)\n/, 'the removal is one call that shows no value (the old snippet ended with run(), whose namespace a cell echoes)');
  assert.doesNotMatch(deployed, /run\(\[/);
  assert.ok(deployed.includes(PAUSED_CAPACITY), 'the summary says what a "Getting started" page with no Live URL means, in the words of the scripts (D-012)');
  assert.doesNotMatch(outcome.check.join('\n'), /Getting started/, 'a check created nothing, so there is no link to say it about');
  assert.match(outcome.skipped.join('\n'), /FUAM: {17}not connected \(skip_fuam\)/);
  assert.match(deployed, /read access to FUAM's core semantic model/);
  assert.doesNotMatch(outcome.skipped.join('\n'), /read access to FUAM/, 'a deployment without FUAM does not ask people to read it');
  assert.match(outcome.skipped.join('\n'), /read access to the models they plan for\. Without FUAM the app takes the capacity's load typed by hand/);
  assert.equal(outcome.facts.foundry_endpoint, 'https://b.services.ai.azure.com/api/projects/q', 'the project the app was deployed against wins over the recorded one');
  assert.equal(outcome.facts.capacity_events, 'Capacity Utilization');
  assert.doesNotMatch(JSON.stringify([outcome.facts, outcome.deploy, outcome.skipped]), /THE-CLIENT-SECRET/, 'the secret in the state file is never read into a message');
  assert.deepEqual(outcome.none, {});
  assert.equal(outcome.teardown, 'node scripts/teardown.mjs --environment cuplanner --yes');
});

test('the summary opens with the line the scripts print, read from the project the way scripts/lib/build-info.mjs reads it', withPython, () => {
  const cases = [
    { version: '1.0.0', file: "export const BUILD_INFO = { version: '1.0.0', commit: 'ABC1234' } as const;" },
    { version: '1.0.0', file: "export const BUILD_INFO = { version: '1.0.0', commit: '$Format:%h$' } as const;" },
    { version: '2.1.0-rc.1', file: "export const BUILD_INFO = { version: '2.1.0-rc.1', commit: 'main' } as const;" },
    { version: '1.0.0', file: 'export const BUILD_INFO = { version: "1.0.0", commit: "0123456789abcdef0123456789abcdef01234567" };' },
    { version: '1.0.0' },
  ];
  const folders = cases.map(({ version, file }) => {
    const folder = mkdtempSync(join(tmpdir(), 'cu-build-'));
    writeFileSync(join(folder, 'package.json'), JSON.stringify({ name: 'x', version }));
    if (file) {
      mkdirSync(join(folder, 'packages', 'shared', 'src'), { recursive: true });
      writeFileSync(join(folder, 'packages', 'shared', 'src', 'build-info.ts'), file);
    }
    return folder;
  });
  const bare = mkdtempSync(join(tmpdir(), 'cu-build-'));
  try {
    const outcome = inNotebook(`
from pathlib import Path
base = {name: globals()[name] for name in PARAMETER_NAMES}
line = "AI Capacity Planner v1.0.0 (abc1234)"
result = {"lines": [build_info_line(read_build_info(Path(folder))) for folder in ${JSON.stringify(folders)}], "bare": build_info_line(read_build_info(Path(${JSON.stringify(bare)}))),
          "check": summary_lines({**base, "mode": "check"}, {}, [], build=line), "update": summary_lines({**base, "mode": "update-agents"}, {}, [], build=line),
          "deploy": summary_lines({**base, "mode": "deploy"}, {}, [], build=line), "plain": summary_lines({**base, "mode": "check"}, {}, [])}
`);
    const sameAsScripts = folders.map((folder) => buildInfoLine(readBuildInfo(folder, { git: () => undefined })));
    assert.deepEqual(outcome.lines, sameAsScripts, 'the notebook and the scripts say the same thing about the same project');
    assert.deepEqual(outcome.lines, ['AI Capacity Planner v1.0.0 (abc1234)', 'AI Capacity Planner v1.0.0', 'AI Capacity Planner v2.1.0-rc.1', 'AI Capacity Planner v1.0.0 (0123456789abcdef0123456789abcdef01234567)', 'AI Capacity Planner v1.0.0']);
    assert.equal(outcome.bare, 'AI Capacity Planner (its version could not be read)', 'a project with no package.json is not given a version');
    for (const mode of ['check', 'update', 'deploy']) assert.deepEqual(outcome[mode].slice(0, 2), ['AI Capacity Planner v1.0.0 (abc1234)', ''], mode);
    assert.doesNotMatch(outcome.plain[0], /AI Capacity Planner/, 'without a line there is none');
  } finally {
    for (const folder of [...folders, bare]) rmSync(folder, { recursive: true, force: true });
  }
});
