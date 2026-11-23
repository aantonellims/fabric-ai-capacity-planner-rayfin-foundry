/**
 * The advisor's bridge to the Fabric IQ MCP server (read-only semantic model tools), called by the app
 * through the `fabricIq` Rayfin function. The agent never calls Fabric IQ itself: it asks the app, which
 * runs the tools, reads the answers and hands back small, validated results.
 *
 * Two callers are made from the same function: `createFabricIqCaller()` for finding and inspecting models and
 * looking up values (they need the data), and `createFabricIqCaller({ summaryOnly: true })` for the probe
 * runner (a probe only has to run, so the bridge answers with row counts and no business data reaches the browser).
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
