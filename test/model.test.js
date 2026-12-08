import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_MODEL, MIN_CAPACITY, MODELS, MODEL_VERSIONS, QUOTA_REGIONS, QUOTA_REGIONS_LOOKED_AT, RETIREMENT_WARNING_DAYS, describeModel, harnessAdvice, isListedModel, modelList, modelsWithQuota,
  quotaWays, regionsWithQuota, retirementOf, unlistedModelProblem, versionOf,
} from '../scripts/lib/model.mjs';

// What `az cognitiveservices usage list` gives for a region: a row for each model the region offers.
const row = (model, limit, used) => ({ name: { value: `OpenAI.GlobalStandard.${model}` }, limit, currentValue: used });

test('the models a deployment can use are listed with their version, whether they are validated and when they retire; the default is a validated one', () => {
  assert.deepEqual(Object.keys(MODELS), ['gpt-6.1-terra', 'gpt-6.1-sol']);
  assert.deepEqual(MODELS['gpt-6.1-terra'], { version: '2026-10-26', validated: true, retires: '2027-10-26' });
  assert.deepEqual(MODELS['gpt-6.1-sol'], { version: '2026-09-29', validated: true, retires: '2028-03-11' }, 'both models passed the 33 evals on 8 December 2026');
  assert.equal(MODELS[DEFAULT_MODEL].validated, true);
  assert.deepEqual(MODEL_VERSIONS, { 'gpt-6.1-terra': '2026-10-26', 'gpt-6.1-sol': '2026-09-29' });
  assert.equal(versionOf('gpt-5.5'), undefined);
  assert.equal(isListedModel('gpt-6.1-sol'), true);
  for (const name of ['gpt-5.5', 'gpt-6.2-sol', '', 'constructor', '__proto__', undefined]) assert.equal(isListedModel(name), false, String(name));
});

test('a model that is not in the list is refused with the list, with what each model is, and with the way to run another one', () => {
  assert.equal(describeModel('gpt-6.1-terra'), 'gpt-6.1-terra (validated, retires 2027-10-26)');
  assert.equal(describeModel('gpt-6.1-sol'), 'gpt-6.1-sol (validated, retires 2028-03-11)');
  assert.equal(modelList(), 'gpt-6.1-terra (validated, retires 2027-10-26), gpt-6.1-sol (validated, retires 2028-03-11)');
  assert.match(unlistedModelProblem('gpt-5.5'), /^--model "gpt-5\.5" is not a model this project deploys\. The models are: gpt-6\.1-terra \(validated, retires 2027-10-26\), gpt-6\.1-sol \(validated, retires 2028-03-11\)\. .*--foundry-endpoint <url>\.$/);
  // A listed model whose evals have not been run says so.
  MODELS['gpt-6.1-sol'].validated = false;
  try {
    assert.equal(describeModel('gpt-6.1-sol'), 'gpt-6.1-sol (validation pending, retires 2028-03-11)');
  } finally {
    MODELS['gpt-6.1-sol'].validated = true;
  }
});

test('the retirement of a model is told in days, before it and after', () => {
  const terra = (day) => retirementOf('gpt-6.1-terra', Date.parse(`${day}T00:00:00Z`));
  assert.deepEqual(terra('2027-07-28'), { date: '2027-10-26', daysLeft: 90 });
  assert.equal(terra('2027-10-26').daysLeft, 0);
  assert.equal(terra('2027-10-27').daysLeft, -1);
  assert.equal(terra('2026-12-08').daysLeft, 322);
  assert.deepEqual(retirementOf('gpt-6.1-sol', Date.parse('2028-03-11T00:00:00Z')), { date: '2028-03-11', daysLeft: 0 });
  assert.equal(retirementOf('nope'), undefined, 'a model that is not in the list has no date');
  assert.equal(RETIREMENT_WARNING_DAYS, 90);
});

test('the other models of the list that have quota in a region are found from the same listing, the validated ones first', () => {
  const both = [row('gpt-6.1-terra', 1000, 1000), row('gpt-6.1-sol', 1000, 400), row('gpt-5.5', 1000, 0)];
  assert.deepEqual(modelsWithQuota(both, { except: 'gpt-6.1-terra' }), [{ model: 'gpt-6.1-sol', free: 600, validated: true }]);
  assert.deepEqual(modelsWithQuota([row('gpt-6.1-terra', 1000, 200), row('gpt-6.1-sol', 1000, 900)], { except: 'gpt-6.1-sol' }), [{ model: 'gpt-6.1-terra', free: 800, validated: true }]);
  assert.deepEqual(modelsWithQuota([row('gpt-6.1-sol', 1000, 900)], { except: 'gpt-6.1-terra' }), [], `${100} is below the ${MIN_CAPACITY} that one conversation needs`);
  assert.deepEqual(modelsWithQuota([row('gpt-6.1-sol', 1000, 800)], { except: 'gpt-6.1-terra' }).map((entry) => entry.free), [200], 'exactly the least is enough');
  assert.deepEqual(modelsWithQuota([], { except: 'gpt-6.1-terra' }), []);
  assert.deepEqual(modelsWithQuota(undefined, { except: 'gpt-6.1-terra' }), []);
  assert.deepEqual(modelsWithQuota([row('gpt-6.1-sol', 1000, 0)], { except: 'gpt-6.1-terra', sku: 'Standard' }), [], 'another deployment type is another quota');
});

test('the other regions are looked at once each, a bounded number of them, and a region that cannot be read is not counted as looked at', () => {
  const asked = [];
  const listings = {
    swedencentral: [row('gpt-6.1-terra', 1000, 1000)], eastus2: [row('gpt-6.1-terra', 1000, 1000)], westus3: [row('gpt-6.1-terra', 1000, 100)],
    uksouth: undefined, francecentral: [row('gpt-6.1-sol', 1000, 0)],
  };
  const usageOf = (region) => { asked.push(region); return listings[region]; };
  const found = regionsWithQuota({ model: 'gpt-6.1-terra', location: 'swedencentral', usageOf });
  assert.deepEqual(asked, ['eastus2', 'westus3', 'uksouth', 'francecentral'], 'the region of the run is not asked again, and at most 4 are');
  assert.deepEqual(found, { checked: ['eastus2', 'westus3', 'francecentral'], withQuota: [{ region: 'westus3', free: 900 }] });
  assert.equal(QUOTA_REGIONS_LOOKED_AT, 4);
  assert.ok(QUOTA_REGIONS.includes('swedencentral') && QUOTA_REGIONS.includes('eastus2'));
  assert.deepEqual(regionsWithQuota({ model: 'gpt-6.1-terra', location: 'westeurope', usageOf: () => [row('gpt-6.1-terra', 1000, 1000)] }).withQuota, [], 'every region exhausted: none has quota');
  assert.deepEqual(regionsWithQuota({ model: 'gpt-6.1-terra', location: 'westeurope', usageOf: () => undefined }), { checked: [], withQuota: [] });
});

test('the advice for a quota that falls short names a model that has some, a region only when one has, and always the way out; it says so when no region helps', () => {
  const none = quotaWays({ model: 'gpt-6.1-terra', location: 'swedencentral' });
  assert.match(none, /^Quota is held per region: az cognitiveservices usage list --location <region> -o table shows what another region has\. Or ask for more quota in the Azure portal \(Quotas\)\.$/);
  assert.doesNotMatch(none, /use --location/, 'no region is suggested when none was looked at');

  const exhausted = quotaWays({ model: 'gpt-6.1-terra', location: 'swedencentral', others: { models: [], regions: { checked: ['eastus2', 'westus3'], withQuota: [] } } });
  assert.match(exhausted, /^gpt-6\.1-terra has no free quota in the other regions that were looked at \(eastus2, westus3\), so another region does not help\. Or ask for more quota in the Azure portal \(Quotas\)\.$/);
  assert.doesNotMatch(exhausted, /use --location/, 'QA D-021: another region is not suggested when the model is exhausted in every region that was looked at');

  const full = quotaWays({
    model: 'gpt-6.1-terra', location: 'swedencentral',
    others: { models: [{ model: 'gpt-6.1-sol', free: 600, validated: false }], regions: { checked: ['eastus2'], withQuota: [{ region: 'eastus2', free: 900 }] } },
  });
  assert.match(full, /^gpt-6\.1-sol has 600 free in swedencentral: use --model gpt-6\.1-sol \(notebook: model = "gpt-6\.1-sol"\)\. Its validation is pending: the evals of this repository have not been run on it\. /);
  assert.match(full, /gpt-6\.1-terra has free quota in eastus2 \(900\): use --location <region> \(notebook: location = "<region>"\), which puts the Foundry resources there\. Or ask for more quota in the Azure portal \(Quotas\)\.$/);
  assert.match(quotaWays({ model: 'gpt-6.1-sol', location: 'x', others: { models: [{ model: 'gpt-6.1-terra', free: 300, validated: true }] } }), /use --model gpt-6\.1-terra \(notebook: model = "gpt-6\.1-terra"\)\. It is validated\./);
});

test('the advice for an agent that the harness refused still names the refused models and the default, and now the models of the list', () => {
  assert.match(harnessAdvice(), /gpt-6\.2-sol and gpt-6\.2-astra were refused this way on 23 November 2026, while the models of this project \(gpt-6\.1-terra, gpt-6\.1-sol\) answered\. Run step 1 again with --model gpt-6\.1-terra/);
});
