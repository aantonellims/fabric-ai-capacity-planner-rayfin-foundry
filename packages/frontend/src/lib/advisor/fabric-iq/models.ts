/**
 * Finding the semantic model the admin means.
 *
 * DiscoverArtifacts does not filter: it returns the models the app owner can open and marks the ones that
 * do not match the text "Irrelevant" (a search for "sales" returns every model, all Irrelevant). So the
 * server's order is only a tie-breaker. The name decides first, then the server's relevance.
 *
 * It also lists only the models the app owner has opened, so a text with an id or a portal link in it is not
 * searched: the ids are looked up one by one (model-ids.ts).
 */
import type { FindModelsRequest, FindModelsResult } from '../contracts';

import { runTool, type FabricIqCall } from './caller';
import { toolFailure, toolFailureFrom } from './failure';
import { cleanName, cleanText, isRecord, pick, tryParseJson } from './json';
import { findModelsByIds, idsInQuery, isSemanticModelType } from './model-ids';

export const MAX_MODELS = 8;
/** The tool returns 5 results unless asked for more, which is too few to rank. */
const DISCOVER_LIMIT = 25;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface Candidate {
  artifactId: string;
  name: string;
  workspaceName: string | null;
  relevance: string;
  /** Position in the server's answer. */
  index: number;
}

function isSemanticModel(type: unknown): boolean {
  if (type === undefined) return true; // the search was limited to semantic models
  return typeof type === 'string' && isSemanticModelType(type);
}

function parseCandidates(text: string): Candidate[] | null {
  const parsed = tryParseJson(text);
  if (!parsed.ok) {
    return /\bno\b[^.]{0,40}\b(?:artifacts?|results?|matches|items?)\b/i.test(text.slice(0, 300)) ? [] : null;
  }
  const root = parsed.value;
  const list = Array.isArray(root) ? root : isRecord(root) ? pick(root, 'artifacts') : undefined;
  if (!Array.isArray(list)) return null;

  const candidates: Candidate[] = [];
  list.forEach((entry, index) => {
    if (!isRecord(entry)) return;
    const id = pick(entry, 'ArtifactId');
    const name = cleanName(pick(entry, 'Name'));
    if (typeof id !== 'string' || !GUID.test(id) || name === '' || !isSemanticModel(pick(entry, 'ArtifactType'))) return;
    const relevance = pick(entry, 'relevance');
    candidates.push({
      artifactId: id,
      name,
      workspaceName: cleanText(pick(entry, 'WorkspaceName')) || null,
      relevance: typeof relevance === 'string' ? relevance.toLowerCase() : '',
      index,
    });
  });
  return candidates;
}

const normalize = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

interface Ranked extends Candidate {
  /** 0 exact name, 1 name contains the search, 2 the server finds it relevant, 3 only part of the name matches. */
  tier: number;
}

function tierOf(candidate: Candidate, query: string, tokens: string[]): number | null {
  const name = normalize(candidate.name);
  if (query !== '') {
    if (name === query) return 0;
    if (name.includes(query) || (tokens.length > 1 && tokens.every((token) => name.includes(token)))) return 1;
  }
  if (candidate.relevance !== 'irrelevant') return 2;
  return tokens.some((token) => name.includes(token)) ? 3 : null;
}

function relevanceRank(relevance: string): number {
  if (relevance === 'relevant' || relevance === 'highlyrelevant') return 0;
  if (relevance === 'somewhatrelevant') return 1;
  return relevance === 'irrelevant' ? 3 : 2;
}

function rank(candidates: Candidate[], searchText: string): { matches: Ranked[]; others: Candidate[] } {
  const query = normalize(searchText);
  const tokens = query.split(' ').filter((token) => token !== '');
  const ranked: Ranked[] = [];
  const others: Candidate[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const key = candidate.artifactId.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const tier = tierOf(candidate, query, tokens);
    if (tier === null) others.push(candidate);
    else ranked.push({ ...candidate, tier });
  }
  ranked.sort((a, b) => a.tier - b.tier || relevanceRank(a.relevance) - relevanceRank(b.relevance) || a.index - b.index);
  // Names that only share a word with the search are a last resort: they would bury a real match.
  const strong = ranked.filter((candidate) => candidate.tier <= 2);
  return { matches: strong.length > 0 ? strong : ranked, others };
}

function describe(matches: Ranked[], others: Candidate[], searchText: string): string | null {
  const notes: string[] = [];
  const exact = matches.filter((m) => m.tier === 0);

  if (matches.length === 0) {
    const examples = others.slice(0, 3).map((c) => c.name);
    notes.push(`No semantic model matches "${cleanText(searchText, 80)}".`);
    if (examples.length > 0) {
      notes.push(`The app owner can open other models (for example ${examples.join(', ')}), but none of them matches.`);
    }
    notes.push(
      "Ask the admin for the exact name, or to paste the model's link or id from the Fabric portal: a model that was only just created may not be listed yet."
    );
    return notes.join(' ');
  }
  if (matches.length > MAX_MODELS) {
    notes.push(`${matches.length} semantic models matched, showing ${MAX_MODELS}. Ask the admin for a more specific name.`);
  }
  if (exact.length > 1) {
    notes.push(`${exact.length} models are named "${exact[0].name}", in different workspaces: ask which workspace.`);
  } else if (exact.length === 1 && matches.length > 1) {
    notes.push(`"${exact[0].name}" matches the name exactly; the others are weaker matches.`);
  }
  return notes.length > 0 ? notes.join(' ') : null;
}

export async function findModels(
  call: FabricIqCall,
  request: FindModelsRequest,
  options: { signal?: AbortSignal } = {}
): Promise<FindModelsResult> {
  try {
    const searchText = typeof request?.query === 'string' ? request.query.trim() : '';
    if (searchText === '') {
      return toolFailure('bad_request', 'The search text is empty.', 'Ask the admin for the name of the model.');
    }

    const ids = idsInQuery(searchText);
    if (ids.ids.length > 0 || ids.workspaceIds.length > 0) return await findModelsByIds(call, ids, options.signal);

    // The bridge accepts at most 200 characters of search text; a name is never longer.
    const outcome = await runTool(
      call,
      'DiscoverArtifacts',
      { searchQuery: searchText.slice(0, 200), artifactTypes: ['SemanticModel'], maxResults: DISCOVER_LIMIT },
      options.signal
    );
    if (!outcome.ok) return toolFailureFrom(outcome);

    const candidates = parseCandidates(outcome.text);
    if (candidates === null) {
      return toolFailure('unsupported-response', 'Fabric IQ answered the search in a format the app does not recognize.');
    }

    const { matches, others } = rank(candidates, searchText);
    return {
      ok: true,
      models: matches.slice(0, MAX_MODELS).map((m) => ({
        artifactId: m.artifactId,
        name: m.name,
        workspaceName: m.workspaceName,
        type: 'Semantic Model',
      })),
      note: describe(matches, others, searchText),
    };
  } catch {
    return toolFailure('error', 'The search for models failed.', 'Try again, or ask the admin for the exact name.');
  }
}
