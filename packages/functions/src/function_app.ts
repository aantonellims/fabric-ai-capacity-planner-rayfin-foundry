import {
  AudienceType,
  UserDataFunctions,
  type RayfinContext,
} from '@microsoft/fabric-user-data-functions';
import { BUILD_INFO } from '@rayfin-app/shared';
import type { AgentTurnRequest, AgentTurnResult } from './agent-types.js';

import { SETTING_NAMES as AGENT_SETTING_NAMES, readAgentTarget, type AgentSettingValues } from './agent-config.js';
import { NOT_CONFIGURED, describeAllowList, parseAllowList, type AllowList, type AllowedModels } from './allow-list.js';
import { failedResult } from './agent-protocol.js';
import { runAgentTurn } from './agent-turn.js';
import {
  SETTING_NAMES,
  capacityEventsStatus,
  operationsNotConfigured,
  readSettings,
  runCapacityOperations,
  type CapacityEventOperationsRequest,
  type CapacityEventOperationsResult,
  type CapacityEventsStatus,
  type SettingValues,
} from './capacity-events.js';
import { listFabricCapacities, type CapacityList } from './capacities.js';
import { callFabricIq, type FabricIqRequest, type FabricIqResult } from './fabric-iq.js';

const udf = new UserDataFunctions();

// Where the advisor agent lives comes from two Rayfin secrets that the deployment sets (agent-config.ts). Neither is
// declared in rayfin.yml until `rayfin secret set` adds it: unset means "not connected", which the app shows as a message.
function agentSettings(ctx: RayfinContext<Record<string, any>>): AgentSettingValues {
  /* eslint-disable @typescript-eslint/no-deprecated */
  return {
    projectEndpoint: ctx.getSecret(AGENT_SETTING_NAMES.projectEndpoint),
    agentName: ctx.getSecret(AGENT_SETTING_NAMES.agentName),
  };
  /* eslint-enable @typescript-eslint/no-deprecated */
}

// The models the app may read: `ALLOWED_MODEL_IDS`, which every deployment sets to a list of model ids or to `*` (every
// model). A secret that is missing, blank or holds no id reads as "not configured", and then every model is refused. A
// secret that cannot be read at all counts the same: the answer is never "every model" by default.
function allowList(ctx: RayfinContext<Record<string, any>>): AllowList {
  try {
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    return parseAllowList(ctx.getSecret('ALLOWED_MODEL_IDS'));
  } catch {
    return NOT_CONFIGURED;
  }
}

udf.func(
  'agentTurn',
  async (
    request: AgentTurnRequest,
    ctx: RayfinContext<Record<string, any>, AudienceType.AzureAI>
  ): Promise<AgentTurnResult> => {
    const read = readAgentTarget(agentSettings(ctx));
    if (read.target === null) return failedResult('', 'not_configured', read.problem);
    return runAgentTurn(request, ctx.Tokens.AzureAI, read.target);
  },
  []
);

udf.func(
  'listCapacities',
  async (
    ctx: RayfinContext<Record<string, any>, AudienceType.Fabric>
  ): Promise<CapacityList> => listFabricCapacities(ctx.Tokens.Fabric),
  []
);

udf.func(
  'fabricIq',
  async (
    request: FabricIqRequest,
    ctx: RayfinContext<Record<string, any>, AudienceType.Fabric>
  ): Promise<FabricIqResult> => callFabricIq(request, ctx.Tokens.Fabric, fetch, { allowList: allowList(ctx) }),
  []
);

// Which models the app may read, for step 1 of the app (it lists only those) and for the message when none is
// allowed. It reads the one secret and nothing else; the ids are model ids, not credentials.
udf.func(
  'allowedModels',
  async (ctx: RayfinContext<Record<string, any>>): Promise<AllowedModels> => describeAllowList(allowList(ctx)),
  []
);

// Which build the deployed app is: what the deployment's smoke check compares with the source it deployed.
udf.func('buildInfo', async (): Promise<{ version: string; commit: string }> => ({ version: BUILD_INFO.version, commit: BUILD_INFO.commit }), []);

// The five settings that connect the app to a Capacity Events accelerator. All are optional and none is declared in
// rayfin.yml until `rayfin secret set` adds it: unset means "not connected", not an error.
function capacityEventsSettings(ctx: RayfinContext<Record<string, any>>): SettingValues {
  /* eslint-disable @typescript-eslint/no-deprecated */
  return {
    queryUri: ctx.getSecret(SETTING_NAMES.queryUri),
    database: ctx.getSecret(SETTING_NAMES.database),
    tenantId: ctx.getSecret(SETTING_NAMES.tenantId),
    clientId: ctx.getSecret(SETTING_NAMES.clientId),
    clientSecret: ctx.getSecret(SETTING_NAMES.clientSecret),
  };
  /* eslint-enable @typescript-eslint/no-deprecated */
}

// Whether the app is connected to a Capacity Events accelerator, and the clock of this host (the browser compares it
// with its own). It reads the settings and nothing else (it does not sign in), so it cannot fail on a token.
udf.func(
  'capacityEventsStatus',
  async (ctx: RayfinContext<Record<string, any>>): Promise<CapacityEventsStatus> => capacityEventsStatus(capacityEventsSettings(ctx)),
  []
);

// What each query of one semantic model cost between two moments, one operation at a time, read from the accelerator's
// KQL database by a service principal that has only read access to it: the planner matches its test queries to them.
// The window must be a recent one (the last 24 hours, nothing in the future): the planner asks right after its test
// queries ran.
// No custom audience: the platform refuses one unless the app runs as its own identity (see capacity-events.ts). The
// address, the database and the principal are fixed in the settings.
udf.func(
  'capacityEventOperations',
  async (request: CapacityEventOperationsRequest, ctx: RayfinContext<Record<string, any>>): Promise<CapacityEventOperationsResult> => {
    const { settings } = readSettings(capacityEventsSettings(ctx));
    if (settings === null) return operationsNotConfigured();
    return runCapacityOperations(request, settings, allowList(ctx));
  },
  []
);

