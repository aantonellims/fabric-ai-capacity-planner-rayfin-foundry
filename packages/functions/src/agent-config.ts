/**
 * Where the advisor agent lives, and how the app finds it. The address of the Foundry project is an identifier, not a
 * credential, but it differs for every deployment, so it is not in the code: the deployment (the notebook or
 * scripts/deploy-rayfin.mjs) sets it as the Rayfin secret FOUNDRY_PROJECT_ENDPOINT, and FOUNDRY_AGENT_NAME names the
 * agent when it is not the default. Neither is declared in rayfin.yml until `rayfin secret set` adds it: unset means
 * "not connected", not an error.
 *
 * The app owner's token for Azure AI is sent to this address, so only an address of the shape Foundry gives its
 * projects is accepted: a wrong value can never send the token elsewhere.
 */
export const SETTING_NAMES = {
  projectEndpoint: 'FOUNDRY_PROJECT_ENDPOINT',
  agentName: 'FOUNDRY_AGENT_NAME',
} as const;

export type AgentSettingValues = { [K in keyof typeof SETTING_NAMES]?: string | null };

/** The agent that the deployment creates, used when FOUNDRY_AGENT_NAME is not set. */
export const DEFAULT_AGENT_NAME = 'cu-planner-advisor';

export const AGENT_API_VERSION = 'v1';

/** The Foundry project and the agent in it that one deployment of the app talks to. */
export interface AgentTarget {
  /** https://<account>.services.ai.azure.com/api/projects/<project>, without a trailing slash. */
  projectEndpoint: string;
  agentName: string;
}

/** The address of a Foundry project: https, the Foundry host of an account, and the project's own path, nothing else. */
const PROJECT_ENDPOINT = /^https:\/\/[a-z0-9][a-z0-9-]{0,62}\.services\.ai\.azure\.com\/api\/projects\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}\/?$/i;
const AGENT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;

export type AgentTargetRead = { target: AgentTarget; problem?: undefined } | { target: null; problem: string };

/** The target from the two settings, or why there is none. An empty or missing address is "not connected"; one that is set but wrong says so. */
export function readAgentTarget(values: AgentSettingValues): AgentTargetRead {
  const endpoint = (values.projectEndpoint ?? '').trim();
  if (endpoint === '') {
    return { target: null, problem: `The advisor is not connected to a Foundry agent yet: the Rayfin secret ${SETTING_NAMES.projectEndpoint} is not set. The deployment sets it; to do it by hand, run "rayfin secret set ${SETTING_NAMES.projectEndpoint}" with the project endpoint from the Foundry portal.` };
  }
  if (!PROJECT_ENDPOINT.test(endpoint)) {
    return { target: null, problem: `The Rayfin secret ${SETTING_NAMES.projectEndpoint} is not the address of a Foundry project (https://<account>.services.ai.azure.com/api/projects/<project>).` };
  }
  const name = (values.agentName ?? '').trim() || DEFAULT_AGENT_NAME;
  if (!AGENT_NAME_PATTERN.test(name)) {
    return { target: null, problem: `The Rayfin secret ${SETTING_NAMES.agentName} is not an agent name (letters, digits, hyphens and underscores).` };
  }
  return { target: { projectEndpoint: endpoint.replace(/\/$/, ''), agentName: name } };
}

/** Size limits the function enforces on every request. Keep in step with the frontend. */
export const LIMITS = {
  maxItems: 20,
  maxTextChars: 8_000,
  maxOutputChars: 60_000,
  maxArgsChars: 60_000,
  maxAssistantChars: 24_000,
  maxResultPreviewChars: 600,
  /**
   * A round normally answers in 4 to 15 seconds, the first of a conversation in up to about 25. The managed harness
   * sometimes stalls and never answers (see agent/README.md), so a silent round is cut early and the app starts a new
   * conversation. The Fabric function host aborts at 250 seconds.
   */
  firstRoundTimeoutMs: 45_000,
  laterRoundTimeoutMs: 100_000,
} as const;

export function agentBaseUrl(target: AgentTarget): string {
  return `${target.projectEndpoint}/agents/${target.agentName}/endpoint/protocols/openai`;
}
