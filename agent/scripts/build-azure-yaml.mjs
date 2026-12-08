// Builds the agent definition in azure.yaml from its sources of truth:
//   instructions.md                      -> services.cu-planner-advisor.instructions
//   packages/.../advisor/contracts.ts    -> JSON schemas of the app's function tools
//   skills.lock.json (optional)          -> pinned Foundry skill versions
// Usage (from agent/): node scripts/build-azure-yaml.mjs [--check]
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import YAML from 'yaml';
import { z } from 'zod';

const here = dirname(fileURLToPath(import.meta.url));
const agentDir = resolve(here, '..');
const repoRoot = resolve(agentDir, '..');
const contracts = await import(
  pathToFileURL(resolve(repoRoot, 'packages/frontend/src/lib/advisor/contracts.ts')).href
);

const schema = (zodSchema) => {
  const json = z.toJSONSchema(zodSchema, { io: 'input', unrepresentable: 'any' });
  delete json.$schema;
  return json;
};
const noArgs = { type: 'object', properties: {}, required: [], additionalProperties: false };

const functionTools = [
  {
    name: 'get_scenario',
    description:
      'Returns the planning scenario currently in the app: capacity and existing load, workloads (with the modelArtifactId of the semantic model each one stands for, chosen by the admin in step 1) and their cost per question (kind "unmeasured" and a cost of 0 when nobody measured or typed it yet: the planner never guesses one; rlsExtraPct is the percent the admin assumes row-level security adds to a query, when it applies), usage pattern, sizing policy, evidence level, the latest model profile and the latest forecast summary. Call it first.',
    parameters: noArgs,
  },
  {
    name: 'get_capacity_baseline',
    description:
      'Reads the existing utilization of the capacity from the source the admin chose in the app (FUAM by default; the Fabric Capacity Metrics model only when the admin chooses it, which Microsoft does not support) and returns a summary (source, window, average of the picked days, busy-day peak, busiest hour, data quality). FUAM is only as recent as its last refresh: the data quality says how old the newest reading is. Apply it to the plan with propose_scenario_patch using baseline.useImportedLoad: the plan then holds the busy-day curve (each hour at its 95th percentile), whose average is above the average of the days.',
    parameters: {
      type: 'object',
      properties: {
        capacityName: { type: 'string', maxLength: 200, description: 'Name of the capacity. Omit to use the planned capacity.' },
        days: { type: 'integer', minimum: 1, maximum: 28, description: 'Days of history to read. Default 14.' },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: 'find_semantic_models',
    description:
      'Finds semantic models by name (through Fabric IQ), or by a pasted Fabric link or model id, and returns up to 8 matches with their artifactId and workspace. A model that was only just created or never opened may not be found by name: then ask the admin to paste its link or id from the Fabric portal.',
    parameters: schema(contracts.FindModelsRequestSchema),
  },
  {
    name: 'inspect_semantic_model',
    description:
      'Reads a semantic model\'s structure and metadata (read-only, through Fabric IQ) and returns a complexity profile (score, confidence, what was read, what could not be read and why, risk flags; it sets no cost), an outline of real table, column and measure names for writing probe queries (a cut when the model is large: the app checks every name of a plan against the whole model and refuses a wrong one with the model\'s real names), and testQueries: the number of test queries and the complexity mix the admin chose in step 4.',
    parameters: schema(contracts.InspectModelRequestSchema),
  },
  {
    name: 'find_filter_values',
    description:
      'Looks up exact values (members) in a semantic model for the given search terms, so probe queries can use correct filter values. Returns table, column, value and match score.',
    parameters: schema(contracts.FindValuesRequestSchema),
  },
  {
    name: 'propose_scenario_patch',
    description:
      'Proposes changes to the planning scenario. The admin sees the changes and approves or skips them; the result says which (applied, rejected, or invalid with the reason). When the plan already has what the patch asks for, the result is "unchanged": nothing was changed and nothing is wrong, so do not retry it. Set evidenceLevel honestly (L2 for a cost measured by probes or history, L1 when it rests only on a model profile, L0 for a figure the admin gave you). Never put in a cost that nobody measured or gave you.',
    parameters: schema(contracts.ScenarioPatchSchema),
  },
  {
    name: 'run_forecast',
    description:
      'Runs the app forecast engine on the current scenario and returns the verdict, recommended SKU, planning peak, added CU, drivers, per-SKU table and caveats. Refused while a cost that counts is not measured yet (the planner does not guess one): the error says how to get it.',
    parameters: noArgs,
  },
  {
    name: 'plan_probes',
    description:
      'Proposes a set of read-only DAX probe queries to measure their real CU cost on a semantic model: either test queries (business questions spread over the model\'s facts, dimensions and measures), or, with origin "questions", one query for each of the admin\'s own questions that the app gave you (the Calibrate tab). How many test queries run and how complex they are is the admin\'s choice in step 4 (inspect_semantic_model returns it as testQueries): the app uses it, shares the runs out over your questions, checks every name against the whole model and measures how the questions spread over it. For the admin\'s own questions the app instead checks that every question has a query or is listed under unanswered with the reason, keeps their words, and runs each query once. A plan with a name the model does not have, a complexity that is not the mix asked for, or too little spread is refused with reasons that say what to change: fix exactly those (twice at most; after that the app lets the plan through with the gaps shown on the card). The admin approves or declines in the app; if approved, the app runs the queries itself, one at a time, and returns how many executed, failed or were skipped. Nothing runs before approval. Not offered when the admin reads from FUAM and the app is not connected to the Capacity Events accelerator (FUAM keeps daily totals): the result then says so.',
    parameters: schema(contracts.ProbePlanRequestSchema),
  },
  {
    name: 'read_probe_costs',
    description:
      'Reads the measured CU cost of an approved, completed probe plan: from the capacity events of the Capacity Events accelerator when the app is connected to it (each query’s own cost, there 10 to 20 seconds after it ended), otherwise from the Capacity Metrics data. Returns the average cost of one query (the figure the plan uses), with the median, the 95th percentile, the number of queries, the source and, for the queries it could match, what each query of the plan cost (patterns: for the admin\'s own questions, what each question cost). May report that data is not available yet (the events arrive within seconds; the metrics lag 15 to 60 minutes).',
    parameters: {
      type: 'object',
      properties: { planId: { type: 'string', minLength: 1, maxLength: 80 } },
      required: ['planId'],
      additionalProperties: false,
    },
  },
];

// The agent has no MCP tools on purpose: with the managed harness a model step that mixes a client-side
// function call and a server-side MCP call never completes. The app bridges Fabric IQ itself.
const apiTools = [
  {
    type: 'microsoft_copilot_toolset_preview',
    defaultConfig: { enabled: false },
    configs: [{ name: 'filesystem_read', enabled: true }],
  },
  ...functionTools.map((tool) => ({ type: 'function', ...tool, strict: false })),
];

const yamlPath = resolve(agentDir, 'azure.yaml');
const doc = YAML.parseDocument(readFileSync(yamlPath, 'utf8'));
const service = doc.getIn(['services', 'cu-planner-advisor'], true);
if (!service) throw new Error('services.cu-planner-advisor not found in azure.yaml');

const instructions = readFileSync(resolve(agentDir, 'instructions.md'), 'utf8').replace(/\r\n/g, '\n').trimEnd() + '\n';
const instructionsNode = doc.createNode(instructions);
instructionsNode.type = 'BLOCK_LITERAL';
service.set('instructions', instructionsNode);
// No YAML anchors: tools that share the `noArgs` object would otherwise be written as aliases, and the anchor
// names change on every run, so the file (and `--check`) would never be stable.
service.set('tools', doc.createNode(apiTools, { aliasDuplicateObjects: false }));

const lockPath = resolve(agentDir, 'skills.lock.json');
if (existsSync(lockPath)) {
  // Skills are deployed by azd as azure.ai.skill sibling services; the agent references them by name.
  // A pinned version in skills.lock.json is honoured when it is not "latest".
  const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
  service.set('uses', doc.createNode(['ai-project', ...Object.keys(lock)]));
  service.set(
    'skills',
    doc.createNode(
      Object.entries(lock).map(([name, version]) =>
        version === 'latest' ? { name } : { name, version: String(version) }
      )
    )
  );
}

const next = doc.toString({ lineWidth: 0 });

// The same agent as plain JSON, for the deployment scripts (scripts/deploy-agents.mjs), which run before any npm package is installed and so cannot read YAML or TypeScript.
// It holds what the agent is (kind, name, model, harness, instructions, tools) and the names of its Skills; the deployment adds the version of each Skill it registers and the
// name of the model deployment of the Foundry project it deploys to.
const { kind, name, model, harness, instructions: agentInstructions, tools } = service.toJSON();
const agentJsonPath = resolve(agentDir, 'agent.json');
const nextAgentJson = `${JSON.stringify(
  { kind, name, model, harness, instructions: agentInstructions, tools, skills: existsSync(lockPath) ? Object.keys(JSON.parse(readFileSync(lockPath, 'utf8'))) : [] },
  null,
  2
)}\n`;

if (process.argv.includes('--check')) {
  const current = readFileSync(yamlPath, 'utf8');
  const currentAgentJson = existsSync(agentJsonPath) ? readFileSync(agentJsonPath, 'utf8').replace(/\r\n/g, '\n') : undefined;
  const upToDate = current === next && currentAgentJson === nextAgentJson;
  console.log(upToDate ? 'azure.yaml and agent.json are up to date' : `${current === next ? 'agent.json' : 'azure.yaml'} is OUT OF DATE (run without --check)`);
  process.exit(upToDate ? 0 : 1);
}
writeFileSync(yamlPath, next);
writeFileSync(agentJsonPath, nextAgentJson);
console.log(`azure.yaml and agent.json written: ${apiTools.length} tools (${functionTools.length} function tools), ${existsSync(lockPath) ? 'skills pinned' : 'no skills yet'}`);
