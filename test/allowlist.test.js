import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ALLOW_ALL, ALLOW_LIST_NOT_GIVEN, MAX_ALLOWED_MODELS, allowListProblems, allowListRecord, allowListValue, applyRecordedAllowList, describeAllowList, parseAllowedModels,
} from '../scripts/lib/allowlist.mjs';

const G = (n) => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;
const [A, B, C] = [G(1), G(2), G(3)];

test('a list of model ids is read as the secret will hold it: lower case, trimmed, each id once, in the order given', () => {
  assert.deepEqual(parseAllowedModels(` ${A.toUpperCase()}, ${B} ,${A}`), { ids: [A, B], bad: [] });
  assert.deepEqual(parseAllowedModels(`${A},nope, ,${B}`), { ids: [A, B], bad: ['nope', ''] }, 'whatever is not an id is reported, an empty place included');
  assert.deepEqual(parseAllowedModels(''), { ids: [], bad: [''] });
  assert.deepEqual(parseAllowedModels(undefined), { ids: [], bad: [''] });
});

test('the secret holds the normalized list, or * for every model, and is never blank', () => {
  assert.equal(ALLOW_ALL, '*');
  assert.equal(allowListValue({ allowedModels: ` ${B.toUpperCase()}, ${A}, ${B}` }), `${B},${A}`);
  assert.equal(allowListValue({ allowAllModels: true }), '*');
  assert.equal(allowListValue({}), undefined, 'a run that gave neither has no value to set');
  assert.equal(allowListValue({ allowedModels: '' }), undefined);
});

test('exactly one of the two options is needed to deploy the app, and the refusal says what to do', () => {
  const required = (options) => allowListProblems(options, { required: true });
  assert.deepEqual(required({ allowedModels: `${A},${B}` }), []);
  assert.deepEqual(required({ allowAllModels: true }), []);
  assert.deepEqual(required({}), [ALLOW_LIST_NOT_GIVEN]);
  assert.match(required({ allowedModels: `${A}`, allowAllModels: true }).join(' '), /--allowed-models or --allow-all-models, not both/);
  // The refusal names both options, where a model id is found, and what the second one lets every user of the app do.
  assert.match(ALLOW_LIST_NOT_GIVEN, /--allowed-models <id>,<id>/);
  assert.match(ALLOW_LIST_NOT_GIVEN, /--allow-all-models/);
  assert.match(ALLOW_LIST_NOT_GIVEN, /GUID after \/semanticmodels\/ \(or \/datasets\/\)/);
  assert.match(ALLOW_LIST_NOT_GIVEN, /GUID after \/groups\/ is its workspace/);
  assert.match(ALLOW_LIST_NOT_GIVEN, /every user of the app .*inspection,\s+value look-ups and test queries.*every semantic model that the person who deploys can read/s);
  assert.match(ALLOW_LIST_NOT_GIVEN, /run as the person who deploys/);
});

test('a run that does not deploy the app does not need the choice, but a choice that is given has to be well made', () => {
  const optional = (options) => allowListProblems(options, { required: false });
  assert.deepEqual(optional({}), []);
  assert.deepEqual(optional({ allowAllModels: true }), []);
  assert.match(optional({ allowedModels: `${A},nope` }).join(' '), /--allowed-models must be semantic model ids \(GUIDs\) separated by commas: "nope" is not one/);
  assert.match(optional({ allowedModels: '' }).join(' '), /--allowed-models must be semantic model ids/);
  assert.match(optional({ allowedModels: `${A},` }).join(' '), /--allowed-models must be semantic model ids/, 'a comma at the end leaves an empty place');
  const many = Array.from({ length: MAX_ALLOWED_MODELS + 1 }, (_, index) => `${String(index).padStart(8, '0')}-0000-4000-8000-000000000000`).join(',');
  assert.match(optional({ allowedModels: many }).join(' '), new RegExp(`lists ${MAX_ALLOWED_MODELS + 1} models: at most ${MAX_ALLOWED_MODELS} are accepted`));
  assert.deepEqual(optional({ allowedModels: Array.from({ length: MAX_ALLOWED_MODELS }, (_, index) => `${String(index).padStart(8, '0')}-0000-4000-8000-000000000000`).join(',') }), []);
  assert.match(optional({ allowedModels: `${A},${A}` }).join(' ') || 'none', /none/, 'the same id twice is fine: it is kept once');
});

test('what a run decided is recorded, so that a rerun without the options keeps it and says so', () => {
  assert.deepEqual(allowListRecord({ allowedModels: `${B.toUpperCase()},${A}` }), { mode: 'list', ids: [B, A] });
  assert.deepEqual(allowListRecord({ allowAllModels: true }), { mode: 'all' });
  assert.equal(allowListRecord({}), undefined);

  const listed = { allowedModels: undefined };
  const message = applyRecordedAllowList(listed, { allowedModels: { mode: 'list', ids: [A, B] } });
  assert.equal(listed.allowedModels, `${A},${B}`);
  assert.match(message, /Reusing the allow-list recorded for this environment: 2 semantic models \(/);
  assert.ok(message.includes(A) && message.includes(B), 'the ids are printed');
  const all = {};
  assert.match(applyRecordedAllowList(all, { allowedModels: { mode: 'all' } }), /Reusing .*every semantic model the deployer can read \(--allow-all-models\)/);
  assert.equal(all.allowAllModels, true);

  // A choice that is given wins and nothing is reused; a record that is not well formed is not trusted.
  const given = { allowedModels: C };
  assert.equal(applyRecordedAllowList(given, { allowedModels: { mode: 'all' } }), undefined);
  assert.equal(given.allowedModels, C);
  const explicit = { allowAllModels: true };
  assert.equal(applyRecordedAllowList(explicit, { allowedModels: { mode: 'list', ids: [A] } }), undefined);
  for (const bad of [undefined, {}, { mode: 'list' }, { mode: 'list', ids: [] }, { mode: 'list', ids: ['nope'] }, { mode: 'other' }, { mode: 'list', ids: 'x' }]) {
    const options = {};
    assert.equal(applyRecordedAllowList(options, { allowedModels: bad }), undefined, JSON.stringify(bad));
    assert.deepEqual(options, {}, 'nothing was set');
  }
});

test('the choice is described the same way in the check, the warning and the summary', () => {
  assert.equal(describeAllowList({ allowAllModels: true }), 'every semantic model the deployer can read (--allow-all-models)');
  assert.equal(describeAllowList({ allowedModels: `${A}` }), '1 semantic model');
  assert.equal(describeAllowList({ allowedModels: `${A},${B}` }), '2 semantic models');
});
