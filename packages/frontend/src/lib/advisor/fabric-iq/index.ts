/**
 * The advisor's bridge to the Fabric IQ MCP server (read-only semantic model tools), called by the app
 * through the `fabricIq` Rayfin function. The agent never calls Fabric IQ itself: it asks the app, which
 * runs the tools, reads the answers and hands back small, validated results.
 *
 * Two callers are made from the same function: `createFabricIqCaller()` for finding and inspecting models and
 * looking up values (they need the model's metadata and the matching values), and `createFabricIqCaller({ summaryOnly: true })`
 * for the probe runner (a probe only has to run, so the bridge answers with the row count and the column names of each
 * query, never its rows or the engine's message). The function decides that itself for every query that is not one of
 * the app's own metadata reads: the option can only narrow an answer.
 */
export {
  createFabricIqCaller,
  normalizeOutcome,
  safeMessage,
  type FabricIqCall,
  type FabricIqCallerOptions,
  type FabricIqFailure,
  type FabricIqOutcome,
} from './caller';
export { findModels, MAX_MODELS } from './models';
export { inspectModel, RESULT_BUDGET_CHARS, type InspectModelOutput } from './inspect';
export { findFilterValues, MAX_MATCHES } from './values';
export { METADATA_QUERIES } from './metadata';
export { measureLogicQuery } from './logic';
