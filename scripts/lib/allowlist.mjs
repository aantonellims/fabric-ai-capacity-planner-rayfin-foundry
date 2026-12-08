// Which semantic models the app may read, and how a deployment says so. The app's functions run as the person who deploys, so without a limit every person who can open the app
// can run model inspection, value look-ups and test queries on every model that person can read. A deployment therefore always sets the Rayfin secret ALLOWED_MODEL_IDS:
// the ids of the models, comma separated, in lower case, or the single character * (every model: the explicit opt-out). The app reads it (packages/functions/src/fabric-iq.ts);
// a missing, blank or malformed value means "not configured" and every model is refused.
import { GUID, shown } from './validate.mjs';

export const ALLOW_ALL = '*';
export const SECRET_NAME = 'ALLOWED_MODEL_IDS';
// Each id is looked up before the deployment starts, and the value is one Rayfin secret: a list longer than this is a sign that the other option is meant.
export const MAX_ALLOWED_MODELS = 100;

export const ALLOW_LIST_NOT_GIVEN = [
  'The app has to be told which semantic models it may read, and the deployment does not start without that. Give exactly one of:',
  '  --allowed-models <id>,<id>   only these models (recommended). The id of a model is the GUID after /semanticmodels/ (or /datasets/) in the address that the Fabric portal shows when you open the model;',
  '                               the GUID after /groups/ is its workspace, not the model.',
  '  --allow-all-models           every semantic model that the person who deploys can read. The app\'s functions run as the person who deploys, so every user of the app can then run model inspection,',
  '                               value look-ups and test queries on every semantic model that the person who deploys can read.',
].join('\n');

// What the same warning says wherever it is printed.
export const ALLOW_ALL_WARNING = 'WARNING: --allow-all-models lets every person who can open the app run model inspection, value look-ups and test queries on every semantic model that the person who deploys can read: '
  + 'the app\'s functions run as the person who deploys, not as the user. --allowed-models <ids> limits the app to the models you name.';

// The ids of a comma separated list as the secret will hold them (lower case, each once, in the order given), and the places that are not an id (an empty one is one).
export function parseAllowedModels(text) {
  const parts = String(text ?? '').split(',').map((part) => part.trim());
  return { ids: [...new Set(parts.filter((part) => GUID.test(part)).map((part) => part.toLowerCase()))], bad: parts.filter((part) => !GUID.test(part)) };
}

const wellFormed = (ids) => Array.isArray(ids) && ids.length > 0 && ids.length <= MAX_ALLOWED_MODELS && ids.every((id) => typeof id === 'string' && GUID.test(id));

// What to set the secret to for a run: * or the normalized list; undefined when the run made no choice (or both, which allowListProblems refuses).
export function allowListValue(options) {
  const listed = options.allowedModels !== undefined;
  if (options.allowAllModels) return listed ? undefined : ALLOW_ALL;
  if (!listed) return undefined;
  const { ids, bad } = parseAllowedModels(options.allowedModels);
  return ids.length && !bad.length ? ids.join(',') : undefined;
}

// What is wrong with the choice, one sentence each. `required`: the run deploys the app, so a choice has to be made.
export function allowListProblems(options, { required }) {
  const listed = options.allowedModels !== undefined;
  if (listed && options.allowAllModels) return ['Give --allowed-models or --allow-all-models, not both: the first limits the app to the models you list, the second lifts every limit.'];
  if (listed) {
    const { ids, bad } = parseAllowedModels(options.allowedModels);
    if (bad.length || !ids.length) {
      const first = bad.find(Boolean);
      return [`--allowed-models must be semantic model ids (GUIDs) separated by commas${first ? `: "${shown(first)}" is not one` : ''}.`];
    }
    if (ids.length > MAX_ALLOWED_MODELS) {
      return [`--allowed-models lists ${ids.length} models: at most ${MAX_ALLOWED_MODELS} are accepted (the deployment looks each one up before it starts). Give fewer, or use --allow-all-models if the app should read every model the deployer can read.`];
    }
    return [];
  }
  return required && !options.allowAllModels ? [ALLOW_LIST_NOT_GIVEN] : [];
}

// What a run decided, as it is kept in the state of the environment. undefined when it decided nothing.
export function allowListRecord(options) {
  const value = allowListValue(options);
  if (value === undefined) return undefined;
  return value === ALLOW_ALL ? { mode: 'all' } : { mode: 'list', ids: value.split(',') };
}

export function describeAllowList(options) {
  if (options.allowAllModels) return 'every semantic model the deployer can read (--allow-all-models)';
  const count = parseAllowedModels(options.allowedModels).ids.length;
  return `${count} semantic model${count === 1 ? '' : 's'}`;
}

// A rerun that gives neither option keeps what the environment recorded. Sets the option and returns what to print; undefined when there is nothing to reuse (or a choice was given).
export function applyRecordedAllowList(options, state) {
  if (options.allowAllModels || options.allowedModels !== undefined) return undefined;
  const recorded = state?.allowedModels;
  if (recorded?.mode === 'all') {
    options.allowAllModels = true;
    return `Reusing the allow-list recorded for this environment: ${describeAllowList(options)}.`;
  }
  if (recorded?.mode === 'list' && wellFormed(recorded.ids)) {
    options.allowedModels = recorded.ids.join(',');
    return `Reusing the allow-list recorded for this environment: ${describeAllowList(options)} (${recorded.ids.join(', ')}).`;
  }
  return undefined;
}
