/**
 * Looking up exact filter values (ValueSearch) so the agent writes `'Customer'[City] = "Seattle"` and not a guess.
 *
 * Verified live on a model with a value index:
 *   { "Results": { "<search term, lower-cased>": [{ "Table", "Column", "Value", "Score" }, ...] },
 *     "DiagnosticMessages": null | [...], "MWCRaid": "<guid>" }
 * Score is 1 for an exact match and falls with similarity; the server returns at most 20 matches per term.
 * A model without an index answers with empty lists (and a diagnostic message). The reader also accepts a few
 * nearby shapes (an array of { term, matches }, other key spellings) in case the server changes.
 */
import type { FindValuesRequest, FindValuesResult } from '../contracts';

import { runTool, type FabricIqCall } from './caller';
import { toolFailure, toolFailureFrom } from './failure';
import { cleanName, cleanText, isRecord, pick, tryParseJson } from './json';
import { parseColumnRef } from './schema';

export const MAX_MATCHES = 30;

type FoundValue = Extract<FindValuesResult, { ok: true }>['matches'][number];

function firstDefined(...values: unknown[]): unknown {
  return values.find((value) => value !== undefined && value !== null);
}

function readMatch(term: string, entry: unknown): FoundValue | null {
  if (!isRecord(entry)) return null;
  let table = cleanName(firstDefined(pick(entry, 'Table'), pick(entry, 'TableName')));
  let column = cleanName(firstDefined(pick(entry, 'Column'), pick(entry, 'ColumnName')));
  if (table === '' && column !== '') {
    const ref = parseColumnRef(column);
    if (ref) ({ table, column } = ref);
  }
  const raw = firstDefined(pick(entry, 'Value'), pick(entry, 'MatchedValue'), pick(entry, 'Text'));
  const value = typeof raw === 'string' ? cleanText(raw, 120) : typeof raw === 'number' || typeof raw === 'boolean' ? String(raw) : '';
  if (table === '' || column === '' || value === '') return null;

  const rawScore = Number(firstDefined(pick(entry, 'Score'), pick(entry, 'Relevance'), pick(entry, 'Similarity')));
  const score = Number.isFinite(rawScore) ? Math.round(Math.min(1, Math.max(0, rawScore)) * 100) / 100 : 0;
  return { term, table, column, value, score };
}

/** The matches by search term, in the order the server lists the terms. Null when the answer has no results block. */
function readGroups(text: string, searched: string[]): { term: string; entries: unknown[] }[] | null {
  const parsed = tryParseJson(text);
  if (!parsed.ok || !isRecord(parsed.value)) return null;
  const results = pick(parsed.value, 'Results');
  const original = new Map(searched.map((term) => [term.toLowerCase(), term]));
  const termFor = (key: unknown) => {
    const name = typeof key === 'string' ? key : '';
    return original.get(name.toLowerCase()) ?? (cleanText(name, 100) || 'term');
  };

  if (results === null) return [];
  if (isRecord(results)) {
    return Object.entries(results).map(([key, entries]) => ({ term: termFor(key), entries: Array.isArray(entries) ? entries : [] }));
  }
  if (Array.isArray(results)) {
    return results.filter(isRecord).map((group) => {
      const entries = firstDefined(pick(group, 'Matches'), pick(group, 'Results'), pick(group, 'Values'));
      return {
        term: termFor(firstDefined(pick(group, 'Term'), pick(group, 'SearchTerm'), pick(group, 'Query'))),
        entries: Array.isArray(entries) ? entries : [],
      };
    });
  }
  return null;
}

/** Best matches per term, then taken round by round across terms so one chatty term cannot crowd out the others. */
function select(groups: { term: string; entries: unknown[] }[]): FoundValue[] {
  const lists = groups.map((group) => {
    // The same value in the same column is one match, with the best score it was given.
    const best = new Map<string, FoundValue>();
    for (const entry of group.entries) {
      const match = readMatch(group.term, entry);
      if (!match) continue;
      const key = `${match.table}\u0001${match.column}\u0001${match.value}`;
      const known = best.get(key);
      if (!known || match.score > known.score) best.set(key, match);
    }
    return [...best.values()].sort((a, b) => b.score - a.score);
  });

  const taken = lists.map(() => 0);
  let total = 0;
  let progressed = true;
  while (progressed && total < MAX_MATCHES) {
    progressed = false;
    lists.forEach((list, index) => {
      if (taken[index] < list.length && total < MAX_MATCHES) {
        taken[index]++;
        total++;
        progressed = true;
      }
    });
  }
  return lists.flatMap((list, index) => list.slice(0, taken[index]));
}

export async function findFilterValues(
  call: FabricIqCall,
  request: FindValuesRequest,
  options: { signal?: AbortSignal } = {}
): Promise<FindValuesResult> {
  try {
    const terms: string[] = [];
    for (const term of Array.isArray(request?.terms) ? request.terms : []) {
      const clean = typeof term === 'string' ? term.trim() : '';
      if (clean !== '' && !terms.some((known) => known.toLowerCase() === clean.toLowerCase())) terms.push(clean);
    }
    const artifactId = typeof request?.artifactId === 'string' ? request.artifactId.trim() : '';
    if (terms.length === 0 || artifactId === '') {
      return toolFailure('bad_request', 'The model id and at least one search term are needed.', null);
    }

    const outcome = await runTool(call, 'ValueSearch', { artifactId, searchTerms: terms }, options.signal);
    if (!outcome.ok) return toolFailureFrom(outcome);

    const groups = readGroups(outcome.text, terms);
    if (groups === null) {
      return toolFailure('unsupported-response', 'Fabric IQ answered the value search in a format the app does not recognize.');
    }
    return { ok: true, matches: select(groups) };
  } catch {
    return toolFailure('error', 'The value search failed.', 'Try again, or ask the admin for the exact value.');
  }
}
