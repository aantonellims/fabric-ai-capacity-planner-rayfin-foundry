/**
 * Which semantic models the app may read: what the `ALLOWED_MODEL_IDS` secret says, which every deployment sets.
 *
 * - a list of model ids: only those models;
 * - a single `*`: every model the app owner can read, the explicit opt-out;
 * - anything else (the secret is missing, blank, or holds no model id and no `*`): the app is not configured, and it
 *   reads no model at all until its owner deploys it again. The answer to a missing or malformed list is never "every
 *   model": a typo cannot widen what the app may read.
 */

export type AllowListMode = 'list' | 'all' | 'not-configured';

export type AllowList =
  | { mode: 'list'; ids: ReadonlySet<string> }
  | { mode: 'all' }
  | { mode: 'not-configured' };

/** What the app tells the browser about its allow-list: the mode, and the ids (lower case) when it is a list. */
export interface AllowedModels {
  mode: AllowListMode;
  ids: string[];
}

export const ALL_MODELS: AllowList = { mode: 'all' };
export const NOT_CONFIGURED: AllowList = { mode: 'not-configured' };

/** What a model that is not on a list is told. The browser reads this wording to tell a refusal from another failure. */
export const NOT_ALLOWED_MESSAGE = 'This semantic model is not on the list of models this app may read.';

/** What every call is told while the allow-list is not set. */
export const NOT_CONFIGURED_MESSAGE =
  'The allow-list of this app is not set, so it reads no model. Ask the person who deployed the app to deploy it again with the allowed models.';

const GUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/**
 * What a shell or an editor can leave around an id: white space (a byte order mark counts as white space here),
 * straight quotes and apostrophes, and the curly and low quotes (U+2018 to U+201F). `echo "<id>,<id>"` in cmd.exe stores
 * its quotes, so the first and the last id of a list arrive as `"<id>` and `<id>"`.
 */
const AROUND_AN_ID = /^[\s"'\u2018-\u201f]+|[\s"'\u2018-\u201f]+$/g;

/**
 * The allow-list a secret's text says, with model ids in lower case.
 *
 * Every part of the text (split at commas, semicolons and white space) is read without the quotes around it. A text
 * whose only part is `*` is every model. Otherwise it is a list of the parts that are model ids: a part that is not
 * one (a typo, a stray word, a `*` among ids) allows nothing and is left out, so the list never gets wider than what it
 * says, and a text with no id at all is not configured, not "every model".
 */
export function parseAllowList(text: string | null | undefined): AllowList {
  if (typeof text !== 'string') return NOT_CONFIGURED;
  const parts = text
    .split(/[\s,;]+/)
    .map((part) => part.replace(AROUND_AN_ID, ''))
    .filter((part) => part !== '');
  if (parts.length === 1 && parts[0] === '*') return ALL_MODELS;
  const ids = parts.filter((part) => GUID.test(part)).map((part) => part.toLowerCase());
  return ids.length === 0 ? NOT_CONFIGURED : { mode: 'list', ids: new Set(ids) };
}

/** Whether the model may be read. */
export function allows(list: AllowList, modelId: string): boolean {
  return list.mode === 'all' || (list.mode === 'list' && list.ids.has(modelId.toLowerCase()));
}

export function describeAllowList(list: AllowList): AllowedModels {
  return { mode: list.mode, ids: list.mode === 'list' ? [...list.ids].sort() : [] };
}
