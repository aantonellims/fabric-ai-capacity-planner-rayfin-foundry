import test from 'node:test';
import assert from 'node:assert/strict';
import { NPMJS, convertLockfile, isOnNpmjs, lockfileProblems, npmjsTarball, packageName, sameBytes, sha512Of, versionDifferences } from '../scripts/lockfile-to-npmjs.mjs';

const FEED = 'https://feed.example.invalid/org/_packaging/public/npm/registry';
const sha1Of = (hexDigits) => `sha1-${Buffer.from(hexDigits, 'hex').toString('base64')}`;
const SHA1_A = '00112233445566778899aabbccddeeff00112233';
const SHA1_B = 'ffeeddccbbaa99887766554433221100ffeeddcc';
const SHA512_A = `sha512-${Buffer.alloc(64, 1).toString('base64')}`;
const SHA512_B = `sha512-${Buffer.alloc(64, 2).toString('base64')}`;

test('the package a lockfile key stands for', () => {
  assert.equal(packageName('node_modules/zod', {}), 'zod');
  assert.equal(packageName('node_modules/@types/node', {}), '@types/node');
  assert.equal(packageName('node_modules/a/node_modules/@scope/b', {}), '@scope/b');
  assert.equal(packageName('node_modules/alias', { name: 'real-name' }), 'real-name');
});

test('a tarball URL on registry.npmjs.org keeps the name, scoped or not', () => {
  assert.equal(npmjsTarball('zod', `${FEED}/zod/-/zod-3.1.0.tgz`), `${NPMJS}/zod/-/zod-3.1.0.tgz`);
  assert.equal(npmjsTarball('@types/node', `${FEED}/@types/node/-/node-26.6.6.tgz`), `${NPMJS}/@types/node/-/node-26.6.6.tgz`);
  assert.equal(isOnNpmjs(`${NPMJS}/zod/-/zod-3.1.0.tgz`), true);
  assert.equal(isOnNpmjs(`${FEED}/zod/-/zod-3.1.0.tgz`), false);
});

test('the integrity a lockfile holds is the same bytes as the registry publishes, sha1 or sha512, and nothing else is', () => {
  assert.equal(sameBytes(sha1Of(SHA1_A), { shasum: SHA1_A.toUpperCase() }), true);
  assert.equal(sameBytes(sha1Of(SHA1_A), { shasum: SHA1_B }), false);
  assert.equal(sameBytes(SHA512_A, { integrity: SHA512_A }), true);
  assert.equal(sameBytes(SHA512_A, { integrity: `${SHA512_B} ${SHA512_A}` }), true);
  assert.equal(sameBytes(SHA512_A, { integrity: SHA512_B }), false);
  assert.equal(sameBytes('', { shasum: SHA1_A }), false);
  assert.equal(sameBytes(sha1Of(SHA1_A), {}), false);
  assert.equal(sha512Of({ integrity: `sha1-x ${SHA512_B}` }), SHA512_B);
  assert.equal(sha512Of({}), null);
});

const lockOf = () => ({
  lockfileVersion: 3,
  packages: {
    '': { name: 'root', version: '1.0.0' },
    'packages/app': { resolved: 'packages/app', link: true },
    'node_modules/zod': { version: '3.1.0', resolved: `${FEED}/zod/-/zod-3.1.0.tgz`, integrity: sha1Of(SHA1_A) },
    'node_modules/@types/node': { version: '26.6.6', resolved: `${FEED}/@types/node/-/node-26.6.6.tgz`, integrity: SHA512_A },
    'node_modules/plain': { version: '1.0.0', resolved: `${FEED}/plain/-/plain-1.0.0.tgz` },
    'node_modules/already': { version: '2.0.0', resolved: `${NPMJS}/already/-/already-2.0.0.tgz`, integrity: SHA512_B },
  },
});

const registry = (table) => async (name, version) => table[`${name}@${version}`] ?? null;

test('every package that is not on registry.npmjs.org gets its URL and a sha512 integrity, and no version changes', async () => {
  const lock = lockOf();
  const { converted } = await convertLockfile(lock, {
    fetchDist: registry({
      'zod@3.1.0': { shasum: SHA1_A, integrity: SHA512_B },
      '@types/node@26.6.6': { shasum: SHA1_B, integrity: SHA512_A },
      'plain@1.0.0': { shasum: SHA1_B, integrity: SHA512_A },
    }),
    concurrency: 2,
  });
  assert.equal(converted, 3);
  assert.equal(lock.packages['node_modules/zod'].resolved, `${NPMJS}/zod/-/zod-3.1.0.tgz`);
  assert.equal(lock.packages['node_modules/zod'].integrity, SHA512_B);
  assert.equal(lock.packages['node_modules/@types/node'].resolved, `${NPMJS}/@types/node/-/node-26.6.6.tgz`);
  assert.equal(lock.packages['node_modules/plain'].integrity, SHA512_A);
  assert.equal(lock.packages['node_modules/already'].integrity, SHA512_B, 'an entry that is already right is not touched');
  assert.equal(lock.packages['packages/app'].resolved, 'packages/app', 'a workspace link is not a registry entry');
  assert.deepEqual(Object.values(lock.packages).map((entry) => entry.version), Object.values(lockOf().packages).map((entry) => entry.version), 'no version changes');
  assert.deepEqual(lockfileProblems(lock), []);
});

test('a package whose bytes differ on registry.npmjs.org, or that it does not publish, stops the run and names it', async () => {
  const different = lockOf();
  await assert.rejects(
    convertLockfile(different, { fetchDist: registry({ 'zod@3.1.0': { shasum: SHA1_B, integrity: SHA512_B }, '@types/node@26.6.6': { integrity: SHA512_A }, 'plain@1.0.0': { integrity: SHA512_A } }) }),
    /different bytes[^\n]*zod@3\.1\.0/,
  );
  const missing = lockOf();
  await assert.rejects(convertLockfile(missing, { fetchDist: registry({ 'zod@3.1.0': { shasum: SHA1_A, integrity: SHA512_B }, '@types/node@26.6.6': { integrity: SHA512_A } }) }), /does not publish[^\n]*plain@1\.0\.0/);
});

test('what is wrong with a lockfile is listed: another host, and an integrity that is not sha512', () => {
  const problems = lockfileProblems(lockOf());
  assert.equal(problems.length, 5);
  assert.ok(problems.some((line) => /node_modules\/zod: resolved from feed\.example\.invalid/.test(line)));
  assert.ok(problems.some((line) => /node_modules\/zod: integrity is sha1, not sha512/.test(line)));
  assert.ok(problems.some((line) => /node_modules\/plain: integrity is missing, not sha512/.test(line)));
  assert.deepEqual(lockfileProblems({ packages: { '': {}, 'node_modules/x': { resolved: `${NPMJS}/x/-/x-1.0.0.tgz`, integrity: SHA512_A } } }), []);
});

test('the versions a lockfile pins are compared key by key, and an added, removed or changed package is named', () => {
  const lock = lockOf();
  assert.deepEqual(versionDifferences(lock, structuredClone(lock)), []);
  const other = structuredClone(lock);
  other.packages['node_modules/zod'].version = '3.2.0';
  delete other.packages['node_modules/plain'];
  other.packages['node_modules/new'] = { version: '0.1.0' };
  assert.deepEqual(versionDifferences(lock, other), ['node_modules/new: absent -> 0.1.0', 'node_modules/plain: 1.0.0 -> absent', 'node_modules/zod: 3.1.0 -> 3.2.0']);
});