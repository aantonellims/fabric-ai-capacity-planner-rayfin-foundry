/**
 * Finding a model by its id or by a pasted link.
 *
 * DiscoverArtifacts lists only the models the app owner has opened, so a model that was only just created is
 * missing even when it is searched by its exact name, while the tools that take an id (GetSemanticModelSchema,
 * ExecuteQuery, ValueSearch) work with it. So an admin can paste the model's id, or its link from the Fabric
 * portal, and the app asks ResolveFabricItem what the id is, one call per id:
 *
 *   {"fabricItemId":"ea36…","itemType":"SemanticModel","workspaceId":"3704…","instructions":"…"}
 *
 * A semantic model is kept, anything else is left out, and an id that resolves to nothing is reported as missing:
 * a model is never made up. The answer has no display name, so the name is read from the answer of a tiny
 * metadata query on the model (every ExecuteQuery answer says which model it ran on), and is "Semantic model
 * fab1c019" when that cannot be read, until the model is inspected.
 */
import type { FindModelsResult } from '../contracts';

import { runTool, type FabricIqCall, type FabricIqFailure } from './caller';
import { toolFailure, toolFailureFrom } from './failure';
import { cleanName, cleanText, isRecord, pick, splitParts, tryParseJson } from './json';

/** At most this many ids of one request are looked up. */
export const MAX_IDS = 3;

const GUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const HEX = /[0-9a-f]/i;
/**
 * What comes before the id when it names a workspace or a tenant, not an item: the `/groups/` and `/workspaces/` of
 * a portal link, the `ctid=` and `tid=` of its query, or the word in plain text.
 */
const WORKSPACE_CONTEXT =
  /(?:\/(?:groups|workspaces)\/|[?&;#](?:ctid|tid|tenantid|tenant|workspaceid|groupid|workspace)=|\b(?:workspace|group|tenant)(?:\s*id)?\s*[:=]?\s*)$/i;

export interface IdsInQuery {
  /** Distinct ids that may be a model, in the order they appear in the text, lower case, at most MAX_IDS. */
  ids: string[];
  /** Ids beyond MAX_IDS, which are not looked up. */
  skipped: number;
  /** Ids the text says belong to a workspace or a tenant: never looked up. */
  workspaceIds: string[];
}

/** The ids in a search text: a bare id, or the ids of a portal link, told apart by what comes before them. */
export function idsInQuery(query: string): IdsInQuery {
  const ids: string[] = [];
  const workspaceIds: string[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  for (const match of query.matchAll(GUID)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    // A longer run of hex digits is not an id.
    if ((start > 0 && HEX.test(query[start - 1])) || (end < query.length && HEX.test(query[end]))) continue;
    const id = match[0].toLowerCase();
    if (seen.has(id)) continue;
    seen.add(id);
    if (WORKSPACE_CONTEXT.test(query.slice(Math.max(0, start - 24), start))) workspaceIds.push(id);
    else if (ids.length < MAX_IDS) ids.push(id);
    else skipped++;
  }
  return { ids, skipped, workspaceIds };
}

export function isSemanticModelType(type: string): boolean {
  const key = type.toLowerCase().replace(/[^a-z]/g, '');
  return key === 'semanticmodel' || key === 'dataset' || key === 'powerbisemanticmodel' || key === 'powerbidataset';
}

/* ----------------------------------------------------------------------------------------- *
 * One id
 * ----------------------------------------------------------------------------------------- */

type Looked =
  | { kind: 'model'; id: string; name: string | null }
  | { kind: 'other'; id: string; itemType: string }
  | { kind: 'missing'; id: string }
  | { kind: 'failed'; id: string; failure: FabricIqFailure };

/** A metadata query as cheap as they come: it only matters that its answer says which model it ran on. */
export const NAME_QUERY = 'EVALUATE ROW("tables", COUNTROWS(INFO.VIEW.TABLES()))';
/** Reads the name of the model off the answer of a query that ran on it, when the answer says it is this model. */
function nameFromAnswer(text: string, id: string): string | null {
  for (const part of splitParts(text)) {
    if (!('json' in part) || !isRecord(part.json)) continue;
    const model = pick(part.json, 'semanticModel');
    if (!isRecord(model)) continue;
    const answered = pick(model, 'ArtifactId');
    if (typeof answered !== 'string' || answered.toLowerCase() !== id) continue;
    const name = cleanName(pick(model, 'Name'));
    if (name !== '') return name;
  }
  return null;
}

function itemTypeOf(text: string): string | null {
  const parsed = tryParseJson(text);
  if (!parsed.ok || !isRecord(parsed.value)) return null;
  const type = cleanText(pick(parsed.value, 'itemType'), 40);
  return type === '' ? null : type;
}

const unreadable: FabricIqFailure = {
  ok: false,
  code: 'unsupported-response',
  message: 'Fabric IQ answered in a format the app does not recognize.',
};

async function look(call: FabricIqCall, id: string, signal?: AbortSignal): Promise<Looked> {
  const resolved = await runTool(call, 'ResolveFabricItem', { fabricItemId: id }, signal);
  if (!resolved.ok) {
    // The server answers an id it does not know, and the id of a workspace, with a tool error.
    return resolved.code === 'not-found' || resolved.code === 'tool_error' ? { kind: 'missing', id } : { kind: 'failed', id, failure: resolved };
  }
  const itemType = itemTypeOf(resolved.text);
  if (itemType === null) return { kind: 'failed', id, failure: unreadable };
  if (!isSemanticModelType(itemType)) return { kind: 'other', id, itemType };
  // The name is a nicety: whatever goes wrong here, the model is still the model.
  const named = await runTool(call, 'ExecuteQuery', { artifactId: id, daxQueries: [NAME_QUERY], maxRows: 1 }, signal);
  return { kind: 'model', id, name: named.ok ? nameFromAnswer(named.text, id) : null };
}

/* ----------------------------------------------------------------------------------------- *
 * The result
 * ----------------------------------------------------------------------------------------- */

const short = (id: string) => `${id.slice(0, 8)}…`;
const placeholderName = (id: string) => `Semantic model ${id.slice(0, 8)}`;
const NEXT_STEP = 'Ask the admin to paste the link or the id of the semantic model itself from the Fabric portal.';

/** "a report", "an eventhouse": the item type as a noun phrase. */
function article(itemType: string): string {
  const noun = itemType.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
  return `${/^[aeiou]/.test(noun) ? 'an' : 'a'} ${noun}`;
}

function whyNot(hit: Exclude<Looked, { kind: 'model' }>): string {
  if (hit.kind === 'other') return `the id ${short(hit.id)} is ${article(hit.itemType)}, not a semantic model`;
  if (hit.kind === 'missing') {
    return `no item was found with the id ${short(hit.id)}: it may not exist, the app owner may not have access to it, or it may be the id of a workspace`;
  }
  return `the id ${short(hit.id)} could not be looked up (${hit.failure.message.replace(/\.$/, '')})`;
}

const FAILURE_ORDER = ['aborted', 'not-configured', 'not-allowed', 'no-permission', 'rate_limited', 'unavailable'];

/** The failure that explains best why nothing was found: a refusal or an outage says more than an id that is unknown. */
function mostImportantFailure(failures: FabricIqFailure[]): FabricIqFailure {
  const rank = (failure: FabricIqFailure) => {
    const at = FAILURE_ORDER.indexOf(failure.code);
    return at < 0 ? FAILURE_ORDER.length : at;
  };
  return [...failures].sort((a, b) => rank(a) - rank(b))[0];
}

const sentence = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;

/** The found models of `ids`, or the reason there are none. Never throws. */
export async function findModelsByIds(call: FabricIqCall, found: IdsInQuery, signal?: AbortSignal): Promise<FindModelsResult> {
  if (found.ids.length === 0) {
    return { ok: true, models: [], note: `The text points to a workspace, not to a semantic model. ${NEXT_STEP}` };
  }

  const looked = await Promise.all(found.ids.map((id) => look(call, id, signal)));
  const failures = looked.flatMap((hit) => (hit.kind === 'failed' ? [hit.failure] : []));
  if (signal?.aborted || failures.some((failure) => failure.code === 'aborted')) {
    return toolFailure('aborted', 'The request was cancelled.', null);
  }

  const hits = looked.filter((hit): hit is Extract<Looked, { kind: 'model' }> => hit.kind === 'model');
  const rest = looked.filter((hit): hit is Exclude<Looked, { kind: 'model' }> => hit.kind !== 'model');
  const skipped = found.skipped > 0 ? `Only the first ${MAX_IDS} ids were looked up.` : null;

  if (hits.length === 0) {
    // A refusal or an outage is not "not found": say what it is.
    if (failures.length > 0) return toolFailureFrom(mostImportantFailure(failures));
    const reasons = rest.map((hit) => sentence(whyNot(hit)));
    return { ok: true, models: [], note: [...reasons, skipped, NEXT_STEP].filter((text) => text !== null).join(' ') };
  }

  const unnamed = hits.filter((hit) => hit.name === null).length;
  const notes: string[] = [];
  if (unnamed > 0) {
    notes.push(unnamed === 1 ? "The model's real name appears once it is inspected." : "The models' real names appear once they are inspected.");
  }
  if (rest.length > 0) notes.push(`Left out: ${rest.map(whyNot).join('; ')}.`);
  if (skipped) notes.push(skipped);

  return {
    ok: true,
    models: hits.map((hit) => ({ artifactId: hit.id, name: hit.name ?? placeholderName(hit.id), workspaceName: null, type: 'Semantic Model' })),
    note: notes.length > 0 ? notes.join(' ') : null,
  };
}
