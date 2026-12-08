import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILD_INFO_FILE } from '../scripts/lib/build-info.mjs';
import { SECRET_NAME } from '../scripts/lib/allowlist.mjs';

// Contracts between the deployment scripts and the app: each test reads the source of the other side, so that a change on one side that the other does not follow fails here.
const root = fileURLToPath(new URL('..', import.meta.url));
const read = (file) => readFileSync(join(root, file), 'utf8').replace(/\r\n/g, '\n');

// The secrets rayfin.yml declares, with their description, and the ones the generated registry of the functions lists.
const declaredSecrets = () => [...read('rayfin/rayfin.yml').matchAll(/^ {2}- name: ([A-Z0-9_]+)\n {4}description: (.+)$/gm)].map(([, name, description]) => ({ name, description }));
const registeredSecrets = () => [...read('packages/functions/src/secrets.generated.ts').matchAll(/^ {4}([A-Z0-9_]+): string;$/gm)].map(([, name]) => name);

test('the allow-list secret is declared like the others: in rayfin.yml with a description, and in the registry of the functions, which lists every declared secret and no other', () => {
  const declared = declaredSecrets();
  const allow = declared.find((entry) => entry.name === SECRET_NAME);
  assert.ok(allow, `${SECRET_NAME} is declared in rayfin/rayfin.yml`);
  assert.match(allow.description, /semantic models the app may read.*\*/, 'and says what it holds, * included');
  assert.deepEqual(registeredSecrets().sort(), declared.map((entry) => entry.name).sort(), 'rayfin.yml and secrets.generated.ts declare the same secrets');
  assert.ok(registeredSecrets().includes(SECRET_NAME));
  assert.equal(SECRET_NAME, 'ALLOWED_MODEL_IDS');
});

test('the functions read the secret that the deployment sets, and know its * value (until the app is merged this fails: it adds the value)', () => {
  assert.ok(read('packages/functions/src/function_app.ts').includes(`'${SECRET_NAME}'`), 'function_app.ts reads the secret by that name');
  assert.match(read('packages/functions/src/fabric-iq.ts'), /['"]\*['"]/, 'parseAllowList in fabric-iq.ts knows the single character * (every model)');
});

test('git archive writes the commit into the build info: the file has the export-subst attribute', () => {
  assert.match(read('.gitattributes'), /^packages\/shared\/src\/build-info\.ts export-subst$/m);
});

test('the version of the root package.json is the version in the build info of the app (until both are merged this fails: the app adds the file, the release sets the version)', () => {
  const file = BUILD_INFO_FILE.split('\\').join('/');
  assert.ok(existsSync(join(root, file)), `${file} is missing: the app adds it (build info, contract B)`);
  const source = read(file);
  const built = /\bversion\s*:\s*(['"])([^'"]+)\1/.exec(source)?.[2];
  assert.ok(built, `${file} has no version: it exports BUILD_INFO = { version, commit }`);
  assert.equal(built, JSON.parse(read('package.json')).version, 'the version of the app and of the package must be the same one');
  assert.match(source, /\bcommit\s*:\s*(['"])\$Format:%h\$\1/, 'the commit is the placeholder that git archive replaces');
});
