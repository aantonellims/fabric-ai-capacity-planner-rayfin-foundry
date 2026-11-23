#!/usr/bin/env node
// Runs the unit tests of the deployment scripts (test/*.test.js) with the Node.js that runs this file, and passes its arguments on to `node --test`
// (for example --test-name-pattern). The files are listed here because `node --test "test/*.test.js"` only works on Node.js 21 or newer, which
// would leave out Node.js 20, and because Windows shells do not expand the pattern for npm.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const files = fs.readdirSync(path.join(root, 'test')).filter((name) => name.endsWith('.test.js')).sort().map((name) => path.join('test', name));
const result = spawnSync(process.execPath, ['--test', ...process.argv.slice(2), ...files], { cwd: root, stdio: 'inherit' });
process.exit(result.status ?? 1);
