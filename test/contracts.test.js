import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILD_INFO_FILE } from '../scripts/lib/build-info.mjs';

// Contracts between the deployment scripts and the app: each test reads the source of the other side, so that a change on one side that the other does not follow fails here.
const root = fileURLToPath(new URL('..', import.meta.url));
const read = (file) => readFileSync(join(root, file), 'utf8').replace(/\r\n/g, '\n');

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
