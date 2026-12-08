// The one place that decides what the deployment scripts accept as the value of an option, and what they let anywhere near a shell.
//
// On Windows the Azure CLI and npm are batch files (az.cmd, npm.cmd), which Node.js can only start through cmd.exe, and cmd.exe reads a line for more than text: & | < > ^ ( ) and
// the quotes, % (it expands variables even inside quotes) and ! (with delayed expansion). So nothing that is not a program (az, npm, a .cmd file) is started through a shell, and
// whatever reaches one is checked here first: the options are checked when they are read (shapeProblems), and every argument is checked again at the moment a shell would be
// started (assertShellSafe, used by exec in cli.mjs), so that a value that comes from somewhere else (a recorded state, a future option) cannot get through either.
import { nameProblems } from './names.mjs';

export const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// What cmd.exe reads as more than text, and every control character (a line break ends the command line, a null ends the string).
export const SHELL_UNSAFE = /["&|<>^%!`;\u0000-\u001f\u007f]/;

// Only the shims that are batch files need a shell; node.exe, azd.exe and git.exe are started directly, and so are all commands on Linux and macOS.
const BATCH_SHIMS = new Set(['az', 'npm', 'npx']);
export function usesShell(command, platform = process.platform) {
  if (platform !== 'win32') return false;
  const base = String(command).split(/[\\/]/).pop().toLowerCase();
  return /\.(cmd|bat)$/.test(base) || BATCH_SHIMS.has(base);
}

const NAMED = { '"': 'a double quote', '\n': 'a line break', '\r': 'a line break' };
const describeChar = (char) => NAMED[char] ?? (char < ' ' || char === '\u007f' ? 'a control character' : `"${char}"`);
// A value as a person can read it in a message, with what cannot be shown escaped and a long one cut.
export const shown = (value) => JSON.stringify(String(value ?? '')).slice(1, -1).slice(0, 60);

// Throws when any of the values would be read by cmd.exe as more than text. Spaces and parentheses are fine: they are quoted.
export function assertShellSafe(values) {
  for (const value of values) {
    const found = SHELL_UNSAFE.exec(String(value));
    if (found) {
      throw Object.assign(new Error(`The value "${shown(value)}" cannot be passed to a command that runs in a shell (cmd.exe runs az and npm on Windows): it holds ${describeChar(found[0])}. `
        + 'Use letters, digits, spaces and . _ - : / \\ ( ) only.'), { code: 'UNSAFE_ARGUMENT' });
    }
  }
}

// The folder of the project, where the build of the app and the Azure CLI run from on Windows, through cmd.exe. Measured, with cmd.exe started the way Node.js starts a command file and
// the first lines of the command files that npm puts in node_modules\.bin: an ampersand cuts the folder name where the file reads its own place, a caret is dropped from it, and a
// semicolon splits the PATH entry that npm adds for node_modules\.bin; a percent sign, an exclamation mark, a backtick, spaces, parentheses and accents come through. And cmd.exe
// cannot work in a path that starts with two backslashes (a network path, \\server\share or \\wsl$\..., or a device path): it falls back to the Windows folder. Returns
// { problem, fix }, or undefined when the folder is fine (always, where no shell runs the build).
const BREAKS_CMD = /[&^;]/;
const NETWORK_PATH = /^\\\\/;
const MOVE = 'Move the project folder (or copy it with its infra/.deployment folder, which holds the state of earlier runs)';

export function projectFolderProblem(folder, platform = process.platform) {
  if (platform !== 'win32') return undefined;
  const text = String(folder);
  const shownPath = text.replace(/[\u0000-\u001f\u007f]/g, '?');
  const found = BREAKS_CMD.exec(text);
  if (found) {
    return {
      problem: `the path of the project, "${shownPath}", holds "${found[0]}"`,
      fix: `On Windows the build of the app runs through cmd.exe, which misreads a path with "&", "^" or ";". ${MOVE} to a path without them, for example C:\\src\\ai-capacity-planner, then run again.`,
    };
  }
  if (NETWORK_PATH.test(text)) {
    return {
      problem: `the path of the project, "${shownPath}", starts with two backslashes (a network path)`,
      fix: `On Windows the build of the app and the Azure CLI run through cmd.exe, which cannot work from a network path (\\\\server\\share). ${MOVE} to a local drive, for example C:\\src\\ai-capacity-planner, then run again.`,
    };
  }
  return undefined;
}

const LINE = /^[^\u0000-\u001f\u007f]*$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const REGION = /^[a-z0-9]{2,40}$/;
const VERSION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const CAPACITY = /^[1-9][0-9]{0,5}$/;
const MAX_NAME = 256;
const MAX_PATH = 260;

// What each option accepts, for the guide (docs/deployment.md has a table made from the same words, and a test keeps them together).
export const ACCEPTED = [
  { flag: '--subscription', accepts: 'The id of the Azure subscription, a GUID (az account list -o table shows it); a subscription name is not accepted' },
  { flag: '--environment', accepts: '3 to 20 lowercase letters or digits' },
  { flag: '--location', accepts: 'An Azure region name: 2 to 40 lowercase letters or digits, such as swedencentral or eastus2' },
  { flag: '--model', accepts: 'The name of a model that the scripts list, letters, digits, . _ and - (at most 64)' },
  { flag: '--model-version', accepts: 'Letters, digits, . _ and - (at most 32), such as 2026-10-26' },
  { flag: '--model-capacity', accepts: 'A whole number greater than 0 (thousand tokens per minute), at most 6 digits' },
  { flag: '--model-deployment', accepts: '2 to 64 letters, digits, periods, hyphens and underscores, starting with a letter or digit' },
  { flag: '--resource-group', accepts: 'Up to 90 letters, digits, hyphens, underscores, periods and parentheses, not ending with a period' },
  { flag: '--foundry-name', accepts: '2 to 64 lowercase letters, digits and hyphens, starting and ending with a letter or digit' },
  { flag: '--foundry-project', accepts: '2 to 64 letters, digits, hyphens and underscores, starting with a letter or digit' },
  { flag: '--service-principal', accepts: 'Up to 120 letters, digits, spaces, . _ and -, starting with a letter or digit' },
  { flag: '--azd-path', accepts: `A path of at most ${MAX_PATH} characters that holds no double quote, ampersand, pipe, angle bracket, caret, percent sign, exclamation mark, semicolon, backtick or control character` },
  { flag: '--capacity-id', accepts: 'A GUID' },
  { flag: '--workspace-id', accepts: 'A GUID' },
  { flag: '--capacity-metrics-workspace-id', accepts: 'A GUID' },
  { flag: '--capacity-metrics-model-id', accepts: 'A GUID' },
  { flag: '--allowed-models', accepts: 'Up to 100 semantic model ids (GUIDs), separated by commas' },
  { flag: '--capacity-name', accepts: `A name of at most ${MAX_NAME} characters on one line: it goes to the Fabric API as text` },
  { flag: '--workspace-name', accepts: `A name of at most ${MAX_NAME} characters on one line: it goes to the Fabric API as text` },
  { flag: '--fuam-workspace', accepts: `A name of at most ${MAX_NAME} characters on one line, or a GUID` },
  { flag: '--fuam-model', accepts: `A name of at most ${MAX_NAME} characters on one line, or a GUID` },
  { flag: '--item-name', accepts: '1 to 64 letters, digits, . _ and -, starting with a letter or digit' },
  { flag: '--foundry-endpoint', accepts: 'https://<account>.services.ai.azure.com/api/projects/<project>' },
  { flag: '--capacity-events-uri', accepts: 'https://<name>.<zone>.kusto.fabric.microsoft.com, nothing after it' },
  { flag: '--capacity-events-database', accepts: 'Up to 128 letters, digits, spaces, . _ and -' },
];

// What is wrong with the shape of the values that were given: one sentence for each. A value that was not given is not checked. Whether the options go together is another question
// (optionProblems in deploy.mjs); this is the part that is true of each option on its own, which is what the preflight asks before it makes a call.
export function valueProblems(options) {
  const problems = [];
  const given = (key) => options[key] !== undefined;
  const check = (key, flag, accepted, sentence) => {
    if (given(key) && !accepted(String(options[key]))) problems.push(sentence(String(options[key]), flag));
  };
  check('subscription', '--subscription', (v) => GUID.test(v), (v, flag) => `${flag} "${shown(v)}" is not a subscription id: use the GUID that "az account list -o table" shows, not the name.`);
  check('location', '--location', (v) => REGION.test(v), (v, flag) => `${flag} "${shown(v)}" is not an Azure region name: use lowercase letters and digits, such as swedencentral.`);
  check('model', '--model', (v) => NAME.test(v), (v, flag) => `${flag} "${shown(v)}" is not a model name: use letters, digits, ".", "_" and "-".`);
  check('modelVersion', '--model-version', (v) => VERSION.test(v), (v, flag) => `${flag} "${shown(v)}" is not a model version: use letters, digits, ".", "_" and "-", such as 2026-10-26.`);
  check('modelCapacity', '--model-capacity', (v) => CAPACITY.test(v), (_v, flag) => `${flag} must be a whole number greater than 0 (thousand tokens per minute).`);
  check('capacityId', '--capacity-id', (v) => GUID.test(v), (v, flag) => `${flag} "${shown(v)}" is not a GUID.`);
  check('itemName', '--item-name', (v) => NAME.test(v), (v, flag) => `${flag} "${shown(v)}" is not a valid name: use 1 to 64 letters, digits, ".", "_" and "-", starting with a letter or digit.`);
  check('azdPath', '--azd-path', (v) => v.length >= 1 && v.length <= MAX_PATH && !SHELL_UNSAFE.test(v), (v, flag) => `${flag} "${shown(v)}" is not a path the scripts can run: it is empty, longer than ${MAX_PATH} characters, or holds a character that a shell reads as more than text (a double quote, & | < > ^ % ! ; or a backtick) or a control character.`);
  for (const [key, flag] of [['workspaceName', '--workspace-name'], ['capacityName', '--capacity-name'], ['fuamWorkspace', '--fuam-workspace'], ['fuamModel', '--fuam-model']]) {
    if (!given(key)) continue;
    const value = String(options[key]);
    if (!LINE.test(value)) problems.push(`${flag} has a line break or another control character in it: a name is one line of text.`);
    else if (value.length > MAX_NAME) problems.push(`${flag} must be at most ${MAX_NAME} characters.`);
    else if (key === 'workspaceName' && !value.trim()) problems.push(`${flag} is blank: give a name, or leave the option out for the default.`);
  }
  return problems;
}

export const shapeProblems = (options) => [...nameProblems(options), ...valueProblems(options)];
