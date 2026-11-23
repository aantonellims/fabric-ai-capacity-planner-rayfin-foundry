// The address the scripts of this folder talk to: the OpenAI-compatible endpoint of the advisor agent in your Foundry project.
//   AGENT_BASE                   the whole address, when you have it
//   FOUNDRY_PROJECT_ENDPOINT     https://<account>.services.ai.azure.com/api/projects/<project>; the agent name is read from agent/agent.json
// With neither, the project that the deployment recorded for the environment is used (infra/.deployment/<environment>/state.json, CU_ENVIRONMENT, default "cuplanner").
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export function agentBase(env = process.env) {
  if (env.AGENT_BASE) return env.AGENT_BASE;
  let endpoint = env.FOUNDRY_PROJECT_ENDPOINT;
  if (!endpoint) {
    const state = join(root, 'infra', '.deployment', env.CU_ENVIRONMENT ?? 'cuplanner', 'state.json');
    if (existsSync(state)) endpoint = JSON.parse(readFileSync(state, 'utf8')).azure?.projectEndpoint;
  }
  if (!endpoint) {
    throw new Error('Say where the agent is: set FOUNDRY_PROJECT_ENDPOINT to the address of your Foundry project (https://<account>.services.ai.azure.com/api/projects/<project>), '
      + 'or AGENT_BASE to the endpoint of the agent. After a deployment from this repository the project is read from infra/.deployment/<environment>/state.json (CU_ENVIRONMENT, default "cuplanner").');
  }
  const name = JSON.parse(readFileSync(join(root, 'agent', 'agent.json'), 'utf8')).name;
  return `${endpoint.replace(/\/$/, '')}/agents/${name}/endpoint/protocols/openai`;
}
