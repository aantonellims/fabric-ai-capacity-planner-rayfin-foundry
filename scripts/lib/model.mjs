// The model the advisor agent runs on, and the quota it needs. scripts/deploy.mjs, scripts/preflight.mjs and scripts/deploy-agents.mjs read it from here;
// infra/main.bicep carries the same defaults, and a test keeps them equal.

// The default model: the one the evals of agent/scripts/eval.mjs are run on (docs/deployment.md#model-and-quota says which models were).
export const DEFAULT_MODEL = 'gpt-6.1-terra';

// The models a deployment can use, by name. `version` is what Azure deploys when --model-version is not given. `validated` says that the evals of agent/scripts/eval.mjs were run on it: the
// Advisor's behavior is only shown on a validated model, and the checks say so for another. `retires` is the date after which Azure no longer serves that version (calls then answer
// 410 Gone: docs/deployment.md#model-retirement), from the Models API (GET .../locations/<region>/models, `deprecation.inference`, read on 8 December 2026); a model whose date is not known here has none.
// Both models passed the 33 evals on 8 December 2026 (docs/deployment.md#model-and-quota has the runs).
export const MODELS = {
  'gpt-6.1-terra': { version: '2026-10-26', validated: true, retires: '2027-10-26' },
  'gpt-6.1-sol': { version: '2026-09-29', validated: true, retires: '2028-03-11' },
};
export const MODEL_VERSIONS = Object.fromEntries(Object.entries(MODELS).map(([name, { version }]) => [name, version]));

export const isListedModel = (model) => Object.hasOwn(MODELS, String(model));

// "gpt-6.1-terra (validated, retires 2027-10-26)", and "validation pending" for a listed model whose evals have not been run.
export const describeModel = (name) => {
  const { validated, retires } = MODELS[name];
  return `${name} (${validated ? 'validated' : 'validation pending'}${retires ? `, retires ${retires}` : ''})`;
};
export const modelList = () => Object.keys(MODELS).map(describeModel).join(', ');

// What stops a run whose --model is not one of the list, before anything is created.
export const unlistedModelProblem = (model) => `--model "${model}" is not a model this project deploys. The models are: ${modelList()}. `
  + 'The Advisor was only evaluated on the validated ones. To run another model, deploy it in your own Foundry project, publish the agent there (agent/README.md) and give --foundry-endpoint <url>.';

// How near a model's retirement is: { date, daysLeft } (negative once it is retired), or undefined when no date is known for it.
export function retirementOf(model, now = Date.now()) {
  const date = MODELS[model]?.retires;
  return date ? { date, daysLeft: Math.ceil((Date.parse(`${date}T00:00:00Z`) - now) / 86_400_000) } : undefined;
}
// The preflight warns this many days before a model retires, and after.
export const RETIREMENT_WARNING_DAYS = 90;

// The Microsoft Copilot harness (preview) takes an agent on any model deployment, and refuses some models only when it runs them: "400 Unsupported parameter: 'reasoning.effort'
// is not supported with this model". A minimal agent on each of these models was sent one message on 23 November 2026; the first two were refused, the others answered.
export const HARNESS_REFUSED = ['gpt-6.2-sol', 'gpt-6.2-astra'];
export const HARNESS_RAN = ['gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-6-sol', 'gpt-6-luna', 'gpt-6-astra', 'gpt-5.6-terra', 'gpt-5.5'];

// What to tell a person whose agent was refused by the harness.
export const harnessAdvice = () => `The preview harness does not run every model: ${HARNESS_REFUSED.join(' and ')} were refused this way on 23 November 2026, while the models of this project (${Object.keys(MODELS).join(', ')}) answered. `
  +   `Run step 1 again with --model ${DEFAULT_MODEL} (the default).`;

// Thousand tokens per minute. The managed harness sends the whole conversation (instructions, three Skills, nine tool schemas) on every round: measured on gpt-6.1-terra
// (the 33 evals of 8 December 2026, 158 rounds), 25.7K input tokens a round at the median, a round every 8 seconds, so one running conversation uses about 190K a minute (the middle half 100K to 250K,
// one in ten above 340K); on gpt-6.1-sol the rounds are faster (5 seconds at the median) and a running conversation uses about 350K a minute.
// 200 therefore serves one conversation at a time (two conversations at once on 200 were turned away in 2 of 33 cases, and passed when run alone), and the harness does not repeat a call that the deployment
// turns away: the Advisor shows "rate limit exceeded" and the admin asks again. 600 is what several conversations need at the same moment. The minimum is the one-at-a-time case.
export const DEFAULT_CAPACITY = 600;
export const MIN_CAPACITY = 200;

// The version of a model that is named without one, or undefined when it is not one of the models above.
export const versionOf = (model) => (isListedModel(model) ? MODELS[model].version : undefined);

// The name of the model deployment a run uses: the one that was chosen, else the name of the model, as infra/modules/foundry.bicep makes it.
export const deploymentNameFor = ({ model, modelDeployment }) => modelDeployment ?? String(model);

// Whether the environment already holds a model deployment that is not the one this run would use: the run then adds a new one beside it, which needs its own quota,
// and moves the agent to it.
export const movesToAnotherDeployment = (options, state) => Boolean(state?.azure?.modelDeploymentName) && state.azure.modelDeploymentName !== deploymentNameFor(options);

// ---------- when there is not enough quota ----------
// Quota is held per subscription, per region and per model, and the usage listing of a region (`az cognitiveservices usage list`) has a row for each model that region offers.
const freeIn = (usages, model, sku) => {
  const row = (Array.isArray(usages) ? usages : []).find((usage) => usage?.name?.value === `OpenAI.${sku}.${model}`);
  return row ? Number(row.limit) - Number(row.currentValue) : undefined;
};

// The other models of the list that have at least `needed` free in this listing: [{ model, free, validated }], the validated ones first, then the one with most free.
export function modelsWithQuota(usages, { except, needed = MIN_CAPACITY, sku = 'GlobalStandard' }) {
  return Object.entries(MODELS).filter(([model]) => model !== except)
    .map(([model, { validated }]) => ({ model, free: freeIn(usages, model, sku), validated }))
    .filter((entry) => Number.isFinite(entry.free) && entry.free >= needed)
    .sort((a, b) => Number(b.validated) - Number(a.validated) || b.free - a.free);
}

// Regions that are looked at when the quota of the chosen one falls short: a few that offer the models of the list. Each costs a call, so the number is bounded.
export const QUOTA_REGIONS = ['swedencentral', 'eastus2', 'westus3', 'uksouth', 'francecentral'];
export const QUOTA_REGIONS_LOOKED_AT = 4;

// Which of the other regions have at least `needed` free for the model: { checked, withQuota }. `checked` holds the regions whose listing could be read (a region that could not be read is
// not one that was looked at), `withQuota` [{ region, free }]. usageOf(region) returns the listing of a region, or undefined when it cannot be read.
export function regionsWithQuota({ model, location, usageOf, needed = MIN_CAPACITY, sku = 'GlobalStandard', regions = QUOTA_REGIONS, limit = QUOTA_REGIONS_LOOKED_AT }) {
  const checked = [];
  const withQuota = [];
  for (const region of regions.filter((name) => name !== location).slice(0, limit)) {
    const usages = usageOf(region);
    if (!Array.isArray(usages)) continue;
    checked.push(region);
    const free = freeIn(usages, model, sku);
    if (Number.isFinite(free) && free >= needed) withQuota.push({ region, free });
  }
  return { checked, withQuota };
}

// What else can be done when the quota falls short, said from what is known: the other listed models that have some here (which command or notebook parameter, and whether the model
// is validated), the regions that were looked at (another region is only suggested when one has quota, and is said not to help when none has), and the way out that is always there.
export function quotaWays({ model, location, others }) {
  const ways = [];
  for (const alternative of others?.models ?? []) {
    ways.push(`${alternative.model} has ${alternative.free} free in ${location}: use --model ${alternative.model} (notebook: model = "${alternative.model}"). `
      + `${alternative.validated ? 'It is validated.' : 'Its validation is pending: the evals of this repository have not been run on it.'}`);
  }
  const regions = others?.regions;
  if (regions?.withQuota.length) {
    ways.push(`${model} has free quota in ${regions.withQuota.map((entry) => `${entry.region} (${entry.free})`).join(', ')}: use --location <region> (notebook: location = "<region>"), which puts the Foundry resources there.`);
  } else if (regions?.checked.length) {
    ways.push(`${model} has no free quota in the other regions that were looked at (${regions.checked.join(', ')}), so another region does not help.`);
  } else {
    ways.push('Quota is held per region: az cognitiveservices usage list --location <region> -o table shows what another region has.');
  }
  ways.push('Or ask for more quota in the Azure portal (Quotas).');
  return ways.join(' ');
}
