/**
 * Real captures of Fabric IQ answers (the text the `fabricIq` function returns), for the specs.
 * `discover-artifacts`, `schema-capacity-metrics`, `execute-error`, `value-search` and `schema-bad-artifact` were
 * captured by agent/scripts/capture-fixtures.mjs, and `demo-schema` the same way from the demo model; the others
 * were captured from the FUAM models (the two with long free text are trimmed: `value-search-matches`,
 * `schema-with-instructions`). The three `execute-metadata` captures are the answers of the app's own metadata call
 * (the three counting queries and the measure logic query, four results each), taken through `inspectModel`.
 * The `bridge-*` captures are the whole result of the function (`ok`, `code`, `message`, `text`, `truncated`) as
 * JSON, because a failure has no text: the lookups of an id by ResolveFabricItem and of a model's name.
 */
import bridgeNameLookupCore from './bridge-name-lookup-core.json?raw';
import bridgeNameLookupDemo from './bridge-name-lookup-demo.json?raw';
import bridgeResolveCoreModel from './bridge-resolve-core-model.json?raw';
import bridgeResolveDemoModel from './bridge-resolve-demo-model.json?raw';
import bridgeResolveNotAllowed from './bridge-resolve-not-allowed.json?raw';
import bridgeResolveReport from './bridge-resolve-report.json?raw';
import bridgeResolveUnknown from './bridge-resolve-unknown.json?raw';
import bridgeResolveWorkspace from './bridge-resolve-workspace.json?raw';
import demoExecuteMetadata from './demo-execute-metadata.txt?raw';
import demoSchema from './demo-schema.txt?raw';
import discoverArtifacts from './discover-artifacts.txt?raw';
import discoverFuamModels from './discover-fuam-models.txt?raw';
import discoverNothingMatches from './discover-nothing-matches.txt?raw';
import executeError from './execute-error.txt?raw';
import executeMetadata from './execute-metadata.txt?raw';
import executeMetadataDirectLake from './execute-metadata-direct-lake.txt?raw';
import executeMultiError from './execute-multi-error.txt?raw';
import schemaBadArtifact from './schema-bad-artifact.txt?raw';
import schemaCapacityMetrics from './schema-capacity-metrics.txt?raw';
import schemaSmallModel from './schema-small-model.txt?raw';
import schemaWithInstructions from './schema-with-instructions.txt?raw';
import valueSearch from './value-search.txt?raw';
import valueSearchMatches from './value-search-matches.txt?raw';

export const FIXTURES = {
  /** The result of the function for a name lookup (a tiny metadata query) on FUAM_Core_SM: the answer says which model it ran on. */
  bridgeNameLookupCore,
  /** The same for the demo model: its name is "Contoso Retail (AI CU demo)". */
  bridgeNameLookupDemo,
  /** ResolveFabricItem on FUAM_Core_SM: `itemType` "SemanticModel". */
  bridgeResolveCoreModel,
  /** ResolveFabricItem on the demo model, which DiscoverArtifacts does not list: `itemType` "SemanticModel". */
  bridgeResolveDemoModel,
  /** ResolveFabricItem on the demo model with an allow-list that does not hold it: ok false, `bad_request`. */
  bridgeResolveNotAllowed,
  /** ResolveFabricItem on a report (FUAM_Core_Report): `itemType` "Report". */
  bridgeResolveReport,
  /** ResolveFabricItem on an id that is nothing: ok false, `tool_error`, the message is the error JSON cut at 300 characters. */
  bridgeResolveUnknown,
  /** ResolveFabricItem on the id of a workspace: the same failure as an unknown id. */
  bridgeResolveWorkspace,
  /** The metadata call on the demo model (8 Import tables, 6 relationships of which 1 many-to-many, 16 measures all readable): four results. */
  demoExecuteMetadata,
  /** GetSemanticModelSchema of the demo model "Contoso Retail (AI CU demo)": 8 tables, with a description on every object. */
  demoSchema,
  /** DiscoverArtifacts for "FUAM_Core_SM": two semantic models and three reports. */
  discoverArtifacts,
  /** DiscoverArtifacts for "FUAM", limited to semantic models: six, two of them rated relevant. */
  discoverFuamModels,
  /** DiscoverArtifacts for "sales": the six models the owner can open, all rated "Irrelevant". */
  discoverNothingMatches,
  /** ExecuteQuery that fails: plain text "DAX query syntax error: ...". */
  executeError,
  /** The metadata call on the Capacity Metrics model: 102 tables, 37 Import, 65 DirectQuery; no measure expression is readable (the fourth result counts 0). */
  executeMetadata,
  /** The metadata call on a Direct Lake model (FUAM_Operations_Demo_SM, 293 measures all readable): one count arrives as the string "608". */
  executeMetadataDirectLake,
  /** Three queries, the middle one fails: answer, error text, answer. Only `tables` and `measures` were asked for. */
  executeMultiError,
  /** GetSemanticModelSchema for an artifact id the server refuses: JSON with Status "error". */
  schemaBadArtifact,
  /** GetSemanticModelSchema of the Fabric Capacity Metrics model: 77 visible tables, 736 columns, 271 measures, 64 relationships. */
  schemaCapacityMetrics,
  /** GetSemanticModelSchema of a model with 6 tables. */
  schemaSmallModel,
  /** GetSemanticModelSchema of a model whose author wrote custom instructions and 4 verified answers. */
  schemaWithInstructions,
  /** ValueSearch with no match: two empty lists and a diagnostic message. */
  valueSearch,
  /** ValueSearch with matches for "lakehouse" and "fuam". */
  valueSearchMatches,
} as const;

export const CAPACITY_METRICS_ID = 'fab1c00d-0000-4000-8000-00000000000d';
export const DEMO_MODEL_ID = 'fab1c019-0000-4000-8000-000000000019';
export const DEMO_WORKSPACE_ID = 'fab1c007-0000-4000-8000-000000000007';
export const CORE_MODEL_ID = 'fab1c014-0000-4000-8000-000000000014';
/** FUAM_Core_Report, a report on FUAM_Core_SM. */
export const REPORT_ID = 'fab1c00b-0000-4000-8000-00000000000b';
/** The workspace of the FUAM models. */
export const FUAM_WORKSPACE_ID = 'fab1c001-0000-4000-8000-000000000001';
/** An id that is nothing. */
export const UNKNOWN_ID = '7b1f3c52-9d84-4e6a-a0b7-3c5d2e8f1a96';
