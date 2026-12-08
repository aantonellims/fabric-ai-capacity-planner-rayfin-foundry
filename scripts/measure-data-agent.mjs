#!/usr/bin/env node
// Measures what a question costs a Fabric data agent, from the capacity events of your own capacity, and writes a file that step 4 of the app can load.
//   node scripts/measure-data-agent.mjs --workspace <name|id> --agent <name|id> --questions <file> --events-uri <url> --output <file.json> (--allowed-models <ids> | --allow-all-models)
// It asks the agent the questions of the file one at a time, at least 55 seconds apart, then reads from the Capacity Events accelerator what each one billed. It changes nothing in Fabric
// (every call is a read, apart from the questions themselves, which spend the agent's capacity), uses the sign-in of the Azure CLI (az login) and nothing secret is typed, and never prints or
// writes a question, an answer, a generated query or a value of the data. docs/measuring-data-agents.md explains it; --help lists the options.
// The modules are in scripts/lib/measure-*.mjs: the route to the agent (the one file to change when Fabric changes it), the accelerator, the assignment of rows to questions, the run.
import fs from 'node:fs';
import { azureToken, hideSecrets, isMain } from './lib/cli.mjs';
import { KUSTO_RESOURCE } from './lib/capacity-events.mjs';
import { createEventsReader } from './lib/measure-events.mjs';
import { HELP, parseArgs } from './lib/measure-options.mjs';
import { POWERBI_RESOURCE, createRoute } from './lib/measure-route.mjs';
import { Refusal, objectIdOf, runMeasurement, tokenExpiryMs } from './lib/measure-run.mjs';

export { validateMeasurement } from './lib/measure-result.mjs';
export { runMeasurement };

// A token of the Azure CLI lasts about an hour, but the CLI may give one that has little of it left; a token is used for 25 minutes at the most, and not when it has less than 10 minutes left
// (a run lasts up to about an hour and a half, and its last read comes after the questions have been paid for).
const TOKEN_MINUTES = 25;
const TOKEN_MIN_LEFT_MS = 10 * 60_000;
const QUESTIONS_FILE_MAX_BYTES = 1024 * 1024;

// An abortable wait: the person's Ctrl+C ends it at once (the waits for the rows are not abortable: they are asked without the signal).
const sleep = (ms, signal) => new Promise((resolve) => {
  if (signal?.aborted) { resolve(); return; }
  const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
  const timer = setTimeout(done, ms);
  signal?.addEventListener('abort', done, { once: true });
});

export function tokens({ read = azureToken, now = Date.now } = {}) {
  const cache = new Map();
  const state = { oid: undefined };
  const token = async (resource) => {
    const hit = cache.get(resource);
    if (hit && now() - hit.at < TOKEN_MINUTES * 60_000 && (hit.expiresMs === undefined || hit.expiresMs - now() > TOKEN_MIN_LEFT_MS)) return hit.value;
    let value;
    try {
      value = read(resource);
    } catch (error) {
      const detail = hideSecrets(String(error?.detail ?? error?.message ?? error)).split('\n').find((line) => line.trim()) ?? 'no detail';
      throw new Refusal(`The Azure CLI gave no access token for ${resource} (${detail.trim().slice(0, 200)}). Sign in with "az login" (to the tenant of Fabric and of the accelerator) and run the command again.`);
    }
    if (!value) throw new Refusal(`The Azure CLI gave an empty access token for ${resource}. Sign in with "az login" and run the command again.`);
    cache.set(resource, { value, at: now(), expiresMs: tokenExpiryMs(value) });
    if (resource === POWERBI_RESOURCE) state.oid = objectIdOf(value);
    return value;
  };
  return { token, state };
}

export async function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(`${error.message}\nRun it with --help to see the options.`);
    return 1;
  }
  if (options.help) {
    console.log(HELP);
    return 0;
  }

  const { token, state } = tokens();
  const controller = new AbortController();
  let interrupts = 0;
  process.on('SIGINT', () => {
    interrupts += 1;
    if (interrupts > 1) process.exit(130);
    console.error('Stopping: no more questions will be sent, and the rows of those that were asked are still read. Press Ctrl+C again to quit at once and lose them.');
    controller.abort();
  });

  const io = {
    say: (line) => console.log(line),
    warn: (line) => console.error(line),
    now: () => Date.now(),
    sleep,
    files: {
      read: (file) => {
        if (fs.statSync(file).size > QUESTIONS_FILE_MAX_BYTES) throw new Error('too large');
        return fs.readFileSync(file, 'utf8');
      },
      exists: (file) => fs.existsSync(file),
      directoryExists: (folder) => fs.existsSync(folder) && fs.statSync(folder).isDirectory(),
      // An empty file is made and taken away again: the one way to know that the result can be written, before the questions that it costs capacity to ask.
      checkWritable: (file) => { fs.writeFileSync(file, '', { flag: 'wx' }); fs.unlinkSync(file); },
      writeNew: (file, text) => fs.writeFileSync(file, text, { flag: 'wx' }),
    },
    route: createRoute({ token }),
    events: createEventsReader({ queryUri: options.eventsUri ?? '', database: options.eventsDatabase, token: () => token(KUSTO_RESOURCE) }),
    get me() { return state.oid; },
    signal: controller.signal,
  };
  const outcome = await runMeasurement(options, io);
  return outcome.exitCode;
}

if (isMain(import.meta.url)) {
  main().then((code) => { process.exitCode = code; }, (error) => {
    console.error(hideSecrets(error instanceof Error ? error.message : 'The measurement failed.'));
    process.exitCode = 1;
  });
}
