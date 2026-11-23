// The model the advisor agent runs on, and the quota it needs. scripts/deploy.mjs, scripts/preflight.mjs and scripts/deploy-agents.mjs read it from here;
// infra/main.bicep carries the same defaults, and a test keeps them equal.

// The default model: the one the evals of agent/scripts/eval.mjs are run on (docs/deployment.md#model-and-quota says which models were). Another model can be asked
// for with --model, and --model-version when it is not one of those below, but its behavior has not been validated.
export const DEFAULT_MODEL = 'gpt-6.1-terra';

// The versions of the models that are known by name, so that --model alone is enough for them. Any other model needs --model-version.
export const MODEL_VERSIONS = {
  'gpt-6.1-terra': '2026-10-26',
  'gpt-6.1-sol': '2026-09-29',
  'gpt-5.5': '2026-04-24',
};

// The Microsoft Copilot harness (preview) takes an agent on any model deployment, and refuses some models only when it runs them: "400 Unsupported parameter: 'reasoning.effort'
// is not supported with this model". A minimal agent on each of these models was sent one message on 23 November 2026; the first two were refused, the others answered.
export const HARNESS_REFUSED = ['gpt-6.2-sol', 'gpt-6.2-astra'];
export const HARNESS_RAN = ['gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-6-sol', 'gpt-6-luna', 'gpt-6-astra', 'gpt-5.6-terra', 'gpt-5.5'];

// What to tell a person whose agent was refused by the harness.
export const harnessAdvice = () => `The preview harness does not run every model: ${HARNESS_REFUSED.join(' and ')} were refused this way on 23 November 2026, while ${HARNESS_RAN.slice(0, 3).join(', ')} and others answered. `
  + `Run step 1 again with --model ${DEFAULT_MODEL} (the default), or another model that answers.`;

// Thousand tokens per minute. One round of a conversation with the advisor is about 13K input tokens (about 35K for the first one, while the three Skills load) and a
// full conversation about 100K (agent/README.md), so 200 serves several admins at once. The minimum is where a busy minute is rate limited: the app waits and asks again.
export const DEFAULT_CAPACITY = 200;
export const MIN_CAPACITY = 100;

// The version of a model that is named without one, or undefined when it is not one of the models above.
export const versionOf = (model) => MODEL_VERSIONS[model];

// The name of the model deployment a run uses: the one that was chosen, else the name of the model, as infra/modules/foundry.bicep makes it.
export const deploymentNameFor = ({ model, modelDeployment }) => modelDeployment ?? String(model);

// Whether the environment already holds a model deployment that is not the one this run would use: the run then adds a new one beside it, which needs its own quota,
// and moves the agent to it.
export const movesToAnotherDeployment = (options, state) => Boolean(state?.azure?.modelDeploymentName) && state.azure.modelDeploymentName !== deploymentNameFor(options);
