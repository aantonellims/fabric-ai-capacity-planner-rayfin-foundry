import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (file) => readFileSync(join(root, file), 'utf8');

// Packages of the app (not of its development tools) that have a published advisory, and the first version that fixes it. `npm audit --omit=dev` finds new ones but needs the network;
// this keeps a fix from being undone by a lockfile that is regenerated or by a range that is lowered.
const FIXED_IN = [
  { name: 'zod', advisory: 'GHSA-mrhx-c7xc-m3w5', version: '4.6.6' },
];

const numbers = (version) => (/\d+\.\d+\.\d+/.exec(version)?.[0] ?? '0.0.0').split('.').map(Number);
const atLeast = (version, minimum) => {
  const [have, need] = [numbers(version), numbers(minimum)];
  const at = have.findIndex((part, index) => part !== need[index]);
  return at < 0 || have[at] > need[at];
};

test('the packages of the app that have an advisory resolve to the version that fixes it, and no range of a workspace asks for less', () => {
  const lock = JSON.parse(read('package-lock.json')).packages;
  const workspaces = readdirSync(join(root, 'packages'), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => `packages/${entry.name}/package.json`);
  const manifests = ['package.json', ...workspaces].filter((file) => existsSync(join(root, file)));
  for (const { name, advisory, version } of FIXED_IN) {
    const copies = Object.entries(lock).filter(([key, entry]) => key.endsWith(`node_modules/${name}`) && !entry.dev);
    assert.ok(copies.length > 0, `package-lock.json has no copy of ${name} that the app ships`);
    for (const [key, entry] of copies) assert.ok(atLeast(entry.version, version), `${key} is ${entry.version}: ${advisory} is fixed in ${name} ${version}`);
    for (const file of manifests) {
      const range = JSON.parse(read(file)).dependencies?.[name];
      if (range) assert.ok(atLeast(range, version), `${file} asks for ${name} ${range}: ${advisory} is fixed in ${version}`);
    }
  }
});
