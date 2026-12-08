import test from 'node:test';
import assert from 'node:assert/strict';
import { exec, root } from '../scripts/lib/cli.mjs';
import { ACCEPTED, SHELL_UNSAFE, assertShellSafe, projectFolderProblem, shapeProblems, usesShell } from '../scripts/lib/validate.mjs';
import { azureBaseArgs, folderProblems, optionProblems, parseArgs, runDeployment } from '../scripts/deploy.mjs';
import { existsSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

const SUB = 'eeeeeeee-5555-4555-8555-555555555555';
const CAP = 'dddddddd-4444-4444-8444-444444444444';

// What cmd.exe, which runs az.cmd and npm.cmd on Windows, reads as more than text, and what a person could type to get at it.
const HOSTILE = [
  ['a double quote', 'a"b'], ['an ampersand', 'a&calc'], ['a pipe', 'a|calc'], ['a caret', 'a^b'], ['a percent', '%PATH%'], ['a semicolon', 'a;b'], ['a backtick', 'a`b'],
  ['a line feed', 'a\nb'], ['a carriage return', 'a\r\nb'], ['a redirect', 'a>b'], ['an input redirect', 'a<b'], ['an exclamation mark', 'a!b'], ['a quote and an ampersand', 'x" & calc & "'],
  ['a null', 'a\u0000b'],
];

// ---------- the decision: which commands go through a shell ----------
test('on Windows only the shims that are batch files go through cmd.exe; executables and every other system run directly', () => {
  for (const command of ['az', 'npm', 'npx', 'az.cmd', 'C:\\Program Files (x86)\\Microsoft SDKs\\Azure\\CLI2\\wbin\\az.cmd', 'C:\\tools\\run.bat', 'AZ', 'Npm.CMD']) assert.equal(usesShell(command, 'win32'), true, command);
  for (const command of [process.execPath, 'C:\\Program Files\\nodejs\\node.exe', 'node', 'azd', 'azd.exe', 'C:\\Users\\x\\azd\\azd.exe', 'git']) assert.equal(usesShell(command, 'win32'), false, command);
  for (const platform of ['linux', 'darwin']) for (const command of ['az', 'npm', 'x.cmd']) assert.equal(usesShell(command, platform), false, `${command} on ${platform}`);
});

test('a value that cmd.exe would read as more than text is refused, with the character named, before a shell is started', () => {
  for (const [what, value] of HOSTILE) {
    assert.ok(SHELL_UNSAFE.test(value), `${what} is in the list`);
    assert.throws(() => assertShellSafe(['--name', value]), (error) => error.code === 'UNSAFE_ARGUMENT' && /cannot be passed to a command that runs in a shell/.test(error.message), what);
  }
  assert.throws(() => assertShellSafe(['--name', 'x&y']), /"&"/, 'the message names the character');
  assert.throws(() => assertShellSafe(['--name', 'a\nb']), /a line break/, 'and says it in words when it cannot be shown');
  // What az and npm are given in the deployment: names, ids, regions, spaces and parentheses (they are quoted), and the queries the scripts send.
  for (const value of ['rg-cuplanner-foundry', SUB, 'swedencentral', 'My Subscription (prod)', 'C:\\Program Files (x86)\\azd\\azd.exe', "[?ends_with(roleDefinitionId, '53ca6127-db72-4b80-b1b0-d745d6d5456d')].principalId", "displayName eq 'sp-x-capevents'",
    'modelName=gpt-6.1-terra', 'environmentName=cuplanner', '[0].appId', '--no-audit']) {
    assert.doesNotThrow(() => assertShellSafe(['--name', value]), value);
  }
});

// ---------- the project folder: what runs from it, and what goes to az ----------
test('no path of this machine goes to az with the Azure template: it is given inside the project, where every command runs from', () => {
  const args = azureBaseArgs({ subscription: SUB, location: 'swedencentral' }, ['environmentName=cuplanner']);
  const template = args[args.indexOf('--template-file') + 1];
  assert.equal(isAbsolute(template), false);
  assert.ok(existsSync(join(root, template)), 'and it is where it says');
  assert.doesNotThrow(() => assertShellSafe(args));
  const seen = [];
  exec('az', ['deployment', 'sub', 'what-if', ...args], { platform: 'win32', spawn: (command, spawned, options) => { seen.push(options.cwd); return { status: 0, stdout: '', stderr: '' }; } });
  assert.equal(seen[0], root, 'exec runs from the project folder unless told otherwise');
});

test('a project folder that cmd.exe cannot work from is named on Windows, where the build of the app and the Azure CLI run through it, and is no problem elsewhere', () => {
  for (const [what, folder, said] of [['an ampersand', 'C:\\R&D\\planner', 'holds "&"'], ['a semicolon', 'C:\\a;b\\planner', 'holds ";"'], ['a caret', 'C:\\a^b\\planner', 'holds "^"'],
    ['a network path', '\\\\server\\share\\planner', 'starts with two backslashes'], ['the network path of WSL', '\\\\wsl$\\Ubuntu\\home\\me\\planner', 'starts with two backslashes'],
    ['a device path, which cmd.exe cannot work in either', '\\\\?\\C:\\src\\planner', 'starts with two backslashes']]) {
    const found = projectFolderProblem(folder, 'win32');
    assert.ok(found, what);
    assert.ok(found.problem.includes(said), `${what}: ${found.problem}`);
    assert.ok(found.problem.includes(folder), `${what}: the message shows the path`);
    assert.match(found.fix, /^On Windows the build of the app .*cmd\.exe.*Move the project folder .* to .*for example C:\\src\\ai-capacity-planner, then run again\.$/, what);
    for (const platform of ['linux', 'darwin']) assert.equal(projectFolderProblem(folder, platform), undefined, `${what} on ${platform}`);
  }
  // Measured with cmd.exe, started the way Node.js starts a command file, on the first lines of the command files that npm puts in node_modules\.bin: these come through.
  for (const folder of ['C:\\src\\planner', 'C:\\Users\\Jérôme Dupont\\Documents (travail)\\planner', 'D:\\Données\\app', 'C:\\Users\\a.b-c_d\\x', 'C:\\100%\\planner', 'C:\\Hello!\\planner', 'C:\\a`b\\planner', 'Z:\\planner']) {
    assert.equal(projectFolderProblem(folder, 'win32'), undefined, folder);
  }
});

test('every run is refused before anything is created when the project folder is one of those, with or without the preflight; the options alone know nothing of the folder', async () => {
  const unsafe = { folder: 'C:\\R&D\\planner', platform: 'win32' };
  assert.deepEqual(folderProblems({ folder: 'C:\\src\\planner', platform: 'win32' }), []);
  assert.deepEqual(folderProblems({ folder: 'C:\\R&D\\planner', platform: 'linux' }), []);
  const problems = folderProblems(unsafe);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /^The path of the project, "C:\\R&D\\planner", holds "&"\. On Windows the build of the app /);
  const argv = ['--subscription', SUB, '--fuam-workspace', 'FUAM', '--allow-all-models'];
  assert.deepEqual(optionProblems(parseArgs(argv)), []);
  for (const [what, args, phase] of [['both steps', argv, 'all'], ['--skip-preflight', [...argv, '--skip-preflight'], 'all'], ['step 1', ['--subscription', SUB], 'provision'], ['step 2', argv, 'rayfin'], ['--what-if', [...argv, '--what-if'], 'all']]) {
    await assert.rejects(runDeployment(args, phase, unsafe), /^Error: The path of the project, "C:\\R&D\\planner", holds "&"/, what);
  }
});

// ---------- exec: a shim gets a checked command line, everything else gets its arguments as they are ----------
function fakeSpawn(calls) {
  return (command, args, options) => { calls.push({ command, args, shell: options.shell }); return { status: 0, stdout: '', stderr: '', error: undefined }; };
}

test('on Windows a batch shim is run through the shell with every argument checked and quoted, and a hostile argument stops the run before anything is started', () => {
  const calls = [];
  exec('az', ['group', 'show', '--name', 'rg x', '--query', '[?a(b)]'], { platform: 'win32', spawn: fakeSpawn(calls) });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].shell, true);
  assert.equal(calls[0].command, 'az group show --name "rg x" --query "[?a(b)]"');
  assert.deepEqual(calls[0].args, []);
  for (const [what, value] of HOSTILE) {
    const attempts = [];
    assert.throws(() => exec('az', ['group', 'show', '--name', value], { platform: 'win32', spawn: fakeSpawn(attempts) }), (error) => error.code === 'UNSAFE_ARGUMENT', what);
    assert.deepEqual(attempts, [], `${what}: nothing was started`);
  }
  assert.throws(() => exec('C:\\R%PATH%D\\az.cmd', ['version'], { platform: 'win32', spawn: fakeSpawn([]) }), (error) => error.code === 'UNSAFE_ARGUMENT', 'the command itself is checked too');
});

test('an executable is started without a shell, and so its arguments reach it exactly as they are, whatever they hold', () => {
  const calls = [];
  const hostile = HOSTILE.map(([, value]) => value);
  exec('C:\\Program Files\\nodejs\\node.exe', ['cli.js', 'up', '--item-name', ...hostile], { platform: 'win32', spawn: fakeSpawn(calls) });
  assert.equal(calls[0].shell, false);
  assert.equal(calls[0].command, 'C:\\Program Files\\nodejs\\node.exe');
  assert.deepEqual(calls[0].args, ['cli.js', 'up', '--item-name', ...hostile]);
  exec('az', ['version'], { platform: 'linux', spawn: fakeSpawn(calls) });
  assert.equal(calls[1].shell, false, 'no shell on Linux or macOS');
  assert.deepEqual(calls[1].args, ['version']);
});

test('a real process started with hostile arguments gets them as text: nothing in them is run', () => {
  const printed = exec(process.execPath, ['-e', 'console.log(JSON.stringify(process.argv.slice(1)))', 'x & echo INJECTED', 'a | b', '"quoted"', '%PATH%', '^caret', 'new\nline', 'a;b', 'a`b']).stdout;
  assert.deepEqual(JSON.parse(printed.trim()), ['x & echo INJECTED', 'a | b', '"quoted"', '%PATH%', '^caret', 'new\nline', 'a;b', 'a`b']);
});

// ---------- the options: what reaches a command is checked when the options are read ----------
// A run of step 1 only: the options of step 2 are still read and checked for their shape, and nothing else is asked of it.
const parse = (...args) => parseArgs(['--subscription', SUB, '--skip-rayfin', ...args]);
const problemsOf = (...args) => optionProblems(parse(...args)).join('\n');

// The options whose values are passed to az (or end up in what az is given): they must hold nothing a shell could read.
const REACH_A_SHELL = ['--subscription', '--location', '--model', '--model-version', '--model-capacity', '--resource-group', '--foundry-name', '--foundry-project', '--model-deployment', '--environment', '--service-principal', '--azd-path'];

test('every option whose value is passed to az refuses what a shell would read, one sentence for each', () => {
  for (const flag of REACH_A_SHELL) {
    for (const [what, value] of HOSTILE) {
      const text = problemsOf(flag, value);
      assert.ok(text.includes(flag), `${flag} with ${what}: ${text || '(no problem found)'}`);
    }
  }
});

test('the values that the options take are the shapes the documentation says, and the usual ones pass', () => {
  assert.equal(problemsOf(), '');
  assert.equal(problemsOf('--location', 'eastus2', '--model', 'gpt-6.1-terra', '--model-version', '2026-10-26', '--model-capacity', '300'), '');
  assert.equal(problemsOf('--azd-path', 'C:\\Program Files\\Azure Dev CLI\\azd.exe'), '', 'spaces are fine: the path is quoted where it needs to be');
  assert.equal(problemsOf('--azd-path', '/home/me/.local/bin/azd'), '');
  assert.equal(problemsOf('--capacity-id', CAP), '');
  assert.match(problemsOf('--subscription', 'My Subscription'), /--subscription "My Subscription" is not a subscription id: use the GUID/);
  assert.match(problemsOf('--location', 'Sweden Central'), /--location "Sweden Central" is not an Azure region name/);
  assert.match(problemsOf('--model-capacity', '0'), /--model-capacity must be a whole number greater than 0/);
  assert.match(problemsOf('--model-capacity', '300K'), /--model-capacity must be a whole number greater than 0/);
  assert.match(problemsOf('--capacity-id', 'nope'), /--capacity-id "nope" is not a GUID/);
  assert.match(problemsOf('--azd-path', ''), /--azd-path/);
  assert.match(problemsOf('--item-name', 'two words'), /--item-name "two words" is not a valid name/);
  assert.equal(problemsOf('--item-name', 'ai-capacity-planner-team'), '');
});

test('a name that only goes to the Fabric API as text may hold punctuation, but never a line break or a control character, and is not too long', () => {
  for (const flag of ['--workspace-name', '--capacity-name', '--fuam-workspace', '--fuam-model']) {
    const around = flag === '--fuam-model' ? ['--fuam-workspace', 'FUAM'] : [];
    assert.equal(problemsOf(...around, flag, 'R&D Capacity (prod) 2027'), '', `${flag}: a real name with an ampersand and parentheses`);
    assert.match(problemsOf(...around, flag, 'two\nlines'), new RegExp(`${flag} .*(line break|control character)`), flag);
    assert.match(problemsOf(...around, flag, 'x'.repeat(257)), new RegExp(`${flag} .*at most 256`), flag);
    assert.match(problemsOf(...around, flag, 'bell\u0007'), new RegExp(flag), flag);
  }
});

test('the shape checks can be run on their own (the preflight without a deployment in mind uses them), and what each option accepts is listed once', () => {
  assert.deepEqual(shapeProblems(parse('--location', 'eastus2')), []);
  assert.match(shapeProblems(parse('--location', 'a&b')).join(), /--location/);
  const flags = ACCEPTED.map((entry) => entry.flag);
  assert.equal(new Set(flags).size, flags.length, 'each option is listed once');
  for (const flag of REACH_A_SHELL) assert.ok(flags.includes(flag), `${flag} is in the list of what each option accepts`);
  for (const entry of ACCEPTED) assert.ok(entry.accepts && entry.accepts.length > 5, `${entry.flag} says what it accepts`);
});
