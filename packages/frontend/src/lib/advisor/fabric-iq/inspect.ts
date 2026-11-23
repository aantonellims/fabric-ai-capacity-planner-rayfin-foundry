/**
 * Inspecting a semantic model: what the agent gets back from `inspect_semantic_model`.
 *
 *   1. GetSemanticModelSchema (no queries): tables, columns, measures, relationships, the author's custom
 *      instructions and verified answers. No storage mode, no expression, no row count, no cardinality.
 *   2. One ExecuteQuery call with the three INFO.VIEW.* metadata queries (storage modes, relationship and object
 *      counts) and the measure logic query (how many measures use each costly pattern, as numbers only). If it
 *      fails the inspection goes on with what the schema gave, and says what is unknown; if only the logic query
 *      fails or reads nothing, the measure logic stays unknown.
 *   3. Only for a model with more than one storage mode: one more small metadata query for the storage mode of
 *      the tables the outline can list, so the agent knows which tables are DirectQuery. Best effort.
 *   4. One more ExecuteQuery call that counts the rows of every table that is not DirectQuery (COUNTROWS, the
 *      likeliest large tables first). Row counts are the one size the app can read: the storage views need model
 *      admin rights, so the model size stays unknown. Best effort; the profile says why when nothing was counted.
 *   5. ModelSignals from all of it, then `profileFromSignals`, then a size-fitted outline.
 *
 * Nothing is guessed: what could not be read is null or flagged as unknown on the profile.
 *
 * `call` must be a normal Fabric IQ caller, not a summary-only one (`createFabricIqCaller({ summaryOnly: true })`):
 * the metadata queries need their rows. A summary-only caller does not fail the inspection, it just leaves every
 * metadata fact unknown, and says so in the signals' notes.
 */
import {
  InspectModelResultSchema,
  ModelOutlineSchema,
  ModelProfileSchema,
  type InspectModelRequest,
  type InspectModelResult,
  type ModelOutline,
  type ModelProfile,
  type ToolFailure,
} from '../contracts';
import { PROFILE_NEXT_STEP, profileFromSignals, UNKNOWN_RLS, UNKNOWN_SIZES } from '../model-profile';
import type { ModelCatalog } from '../model-catalog';

import { runTool, safeMessage, type FabricIqCall } from './caller';
import { catalogFromSchema } from './catalog';
import { toolFailure, toolFailureFrom } from './failure';
import { measureLogicQuery } from './logic';
import {
  METADATA_MAX_ROWS,
  METADATA_QUERIES,
  parseMetadata,
  parseStorageModes,
  storageModesQuery,
  type ModelMetadata,
} from './metadata';
import { buildOutline, fitOutline, largeFactTables, MAX_LIMITS, modeOf, tablesByLikelySize, type StorageModes } from './outline';
import { parseRowCounts, rowCountQueries, summarizeRows, type RowCounts } from './rows';
import { parseSchema, type ParsedSchema } from './schema';
import { readSecurity } from './security';
import { buildSignals, uniformStorageMode, type UnreadFact } from './signals';

/**
 * The most the serialized result may take. The agent handles about 8 KB of tool output, and the tool layer
 * starts cutting the outline at 7,000 characters, so this stays under that and the outline arrives as ranked here.
 */
export const RESULT_BUDGET_CHARS = 6_900;

export interface InspectModelOutput {
  result: InspectModelResult;
  /** The full profile with its signals, for the app. Null when the inspection failed. */
  profile: ModelProfile | null;
  /** The outline for the app: as much as the contract allows. The agent gets a copy fitted to the result budget. */
  outline: ModelOutline | null;
  /** Every table, column and measure of the model, for checking the test queries against. Null when the inspection failed. */
  catalog: ModelCatalog | null;
}

const SCHEMA_PROBLEMS = {
  'not-json': 'Fabric IQ answered with a model schema the app could not read.',
  'no-tables': 'The model schema lists no tables the app can read.',
  'no-details': 'Fabric IQ returned an overview of the model without its columns and measures.',
} as const;

const EMPTY_METADATA: ModelMetadata = { storage: null, relationships: null, objects: null, logic: null, summaryOnly: false };

function lowerConfidence(confidence: ModelProfile['confidence']): ModelProfile['confidence'] {
  return confidence === 'high' ? 'medium' : 'low';
}

/** Puts what could not be read on the profile, so the agent says it instead of presenting a guess as a fact. */
export function annotateUnread(profile: ModelProfile, unread: UnreadFact[]): ModelProfile {
  if (unread.length === 0) return profile;
  return {
    ...profile,
    confidence: lowerConfidence(profile.confidence),
    unknowns: [...profile.unknowns, ...unread.map((fact) => fact.unknown)],
    whyUnknown: { ...profile.whyUnknown, ...Object.fromEntries(unread.map((fact) => [fact.unknown, fact.sentence])) },
    rationale: [...unread.map((fact) => fact.sentence), ...profile.rationale],
  };
}

const ProfileSummarySchema = ModelProfileSchema.omit({ signals: true });

const cancelled = () => toolFailure('aborted', 'The request was cancelled.', null);

/**
 * The storage mode of the tables the outline can list, for a model that has more than one mode. Best effort:
 * when the query does not answer, the modes stay unknown (null) and the inspection goes on.
 */
async function readTableModes(
  call: FabricIqCall,
  artifactId: string,
  schema: ParsedSchema,
  signal?: AbortSignal
): Promise<{ modes: ReadonlyMap<string, string> | null; aborted: boolean }> {
  const names = buildOutline(schema, MAX_LIMITS).tables.map((table) => table.name);
  const query = storageModesQuery(names);
  if (query === null) return { modes: null, aborted: false };
  const outcome = await runTool(call, 'ExecuteQuery', { artifactId, daxQueries: [query], maxRows: names.length }, signal);
  if (!outcome.ok) return { modes: null, aborted: outcome.code === 'aborted' };
  const modes = parseStorageModes(outcome.text);
  return { modes: modes.size > 0 ? modes : null, aborted: false };
}

interface RowReading {
  rows: RowCounts | null;
  /** Why no row was counted, in one sentence. Null when some were, or when the request was cancelled. */
  reason: string | null;
  aborted: boolean;
}

const NO_ROWS = {
  storage: 'Storage modes could not be read, so the app did not risk counting rows on DirectQuery tables.',
  allDirectQuery: 'Every table is DirectQuery, and counting rows would query the data source.',
  mixed: 'The model has DirectQuery tables and the app could not tell which, so it did not count rows.',
  none: 'No table answered the row count.',
} as const;

/**
 * The row count of the tables that can be counted without touching a data source: one more ExecuteQuery call, the
 * likeliest large tables first. Best effort: the profile says why when nothing was counted.
 */
async function readRowCounts(
  call: FabricIqCall,
  artifactId: string,
  schema: ParsedSchema,
  metadata: ModelMetadata,
  modes: StorageModes,
  signal?: AbortSignal
): Promise<RowReading> {
  const none = (reason: string): RowReading => ({ rows: null, reason, aborted: false });
  const storage = metadata.storage;
  if (storage === null) return none(NO_ROWS.storage);
  if (storage.tables > 0 && storage.directQuery === storage.tables) return none(NO_ROWS.allDirectQuery);

  let names = tablesByLikelySize(schema);
  if (storage.directQuery > 0) {
    if (modes === null) return none(NO_ROWS.mixed);
    names = names.filter((name) => {
      const mode = modeOf(modes, name);
      return mode !== null && mode.toLowerCase() !== 'directquery';
    });
    if (names.length === 0) return none(NO_ROWS.mixed);
  }

  const plan = rowCountQueries(names);
  if (plan.queries.length === 0) return none(NO_ROWS.none);
  const outcome = await runTool(call, 'ExecuteQuery', { artifactId, daxQueries: plan.queries, maxRows: 1 }, signal);
  if (!outcome.ok) {
    if (outcome.code === 'aborted') return { rows: null, reason: null, aborted: true };
    return none(`The row count did not run: ${safeMessage(outcome.message, 120) || outcome.code}`);
  }
  const rows = summarizeRows(parseRowCounts(outcome.text, plan.tables));
  return rows ? { rows, reason: null, aborted: false } : none(NO_ROWS.none);
}

export async function inspectModel(
  call: FabricIqCall,
  request: InspectModelRequest,
  options: { signal?: AbortSignal } = {}
): Promise<InspectModelOutput> {
  const failed = (failure: ToolFailure): InspectModelOutput => ({ result: failure, profile: null, outline: null, catalog: null });
  try {
    const artifactId = typeof request?.artifactId === 'string' ? request.artifactId.trim() : '';
    if (artifactId === '') return failed(toolFailure('bad_request', 'The model id is missing.', 'Find the model first.'));

    const schemaOutcome = await runTool(call, 'GetSemanticModelSchema', { artifactId }, options.signal);
    if (!schemaOutcome.ok) return failed(toolFailureFrom(schemaOutcome));
    const parsed = parseSchema(schemaOutcome.text);
    if (!parsed.ok) {
      const message = schemaOutcome.truncated ? 'The model schema is too large to read in full.' : SCHEMA_PROBLEMS[parsed.reason];
      return failed(toolFailure('unsupported-schema', message));
    }
    const schema = parsed.schema;

    const metadataOutcome = await runTool(
      call,
      'ExecuteQuery',
      { artifactId, daxQueries: [...METADATA_QUERIES, measureLogicQuery(largeFactTables(schema))], maxRows: METADATA_MAX_ROWS },
      options.signal
    );
    if (!metadataOutcome.ok && metadataOutcome.code === 'aborted') return failed(cancelled());
    const metadata = metadataOutcome.ok ? parseMetadata(metadataOutcome.text) : EMPTY_METADATA;

    let storageModes: StorageModes = uniformStorageMode(metadata);
    if (storageModes === null && metadata.storage !== null && metadata.storage.tables > 0) {
      const read = await readTableModes(call, artifactId, schema, options.signal);
      if (read.aborted) return failed(cancelled());
      storageModes = read.modes;
    }

    const [counted, secured] = await Promise.all([
      readRowCounts(call, artifactId, schema, metadata, storageModes, options.signal),
      readSecurity(call, artifactId, schema.workspaceId, options.signal),
    ]);
    if (counted.aborted || secured.aborted) return failed(cancelled());
    const reasons: Record<string, string> = {};
    if (counted.reason !== null) reasons[UNKNOWN_SIZES] = counted.reason;
    if (secured.reason !== null) reasons[UNKNOWN_RLS] = secured.reason;

    const built = buildSignals(schema.modelId ?? artifactId, schema, metadata, counted.rows, secured.rls);
    const profile = annotateUnread(profileFromSignals(built.signals, reasons), built.unread);
    const summary = ProfileSummarySchema.parse(profile);
    const nextStep = PROFILE_NEXT_STEP;

    const resultFor = (outline: ModelOutline): InspectModelResult => ({ ok: true, profile: summary, outline, nextStep });
    const agentOutline = fitOutline(schema, storageModes, (outline) => JSON.stringify(resultFor(outline)).length <= RESULT_BUDGET_CHARS);
    const result = InspectModelResultSchema.parse(resultFor(agentOutline));
    const appOutline = ModelOutlineSchema.parse(buildOutline(schema, MAX_LIMITS, storageModes));

    return { result, profile, outline: appOutline, catalog: catalogFromSchema(schema) };
  } catch {
    return failed(toolFailure('error', 'The model could not be inspected.', 'Try again, or measure the cost with test queries.'));
  }
}
